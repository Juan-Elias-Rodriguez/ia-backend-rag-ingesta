#!/usr/bin/env node
// =====================================================================
// ingesta.mjs - Pipeline de ingesta masiva para RAG (ETL para IA)
//
//   Extract   : lee un documento técnico en Markdown (docs/)
//   Transform : lo fragmenta (500-800 caracteres, overlap ~100) y genera
//               embeddings por lotes con OpenRouter (text-embedding-3-small)
//   Load      : hace upsert en Supabase (tabla ai_knowledge_base) y escribe
//               ingestion_sample.json como evidencia
//
// Sin dependencias: solo Node 18+ (fetch nativo).
// Uso:
//   node scripts/ingesta.mjs               ingesta completa
//   node scripts/ingesta.mjs --dry-run     solo fragmenta (sin red)
//   node scripts/ingesta.mjs --no-db       embeddings + JSON, sin cargar a Supabase
//
// Nunca imprime claves: solo códigos HTTP, conteos y fragmentos de texto.
// =====================================================================

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = new Set(process.argv.slice(2));
const DRY_RUN = args.has('--dry-run');
const NO_DB = args.has('--no-db');

// ---------------------------- Configuración ----------------------------
const CONFIG = {
  doc: join(ROOT, 'docs', 'manual_pgvector_rag.md'),
  out: process.env.OUT_FILE || join(ROOT, 'ingestion_sample.json'),
  model: 'openai/text-embedding-3-small',
  dimensions: 1536,
  chunkMin: 500,   // el corte busca un límite natural a partir de este largo
  chunkMax: 700,   // largo máximo del fragmento (dentro del rango 500-800)
  overlap: 100,    // caracteres que se repiten entre fragmentos
  batchSize: 10,   // fragmentos por solicitud a OpenRouter / por insert
  table: 'ai_knowledge_base',
  testQuestion: '¿Qué diferencia hay entre IVFFlat y HNSW?',
};

// ------------------------------ Entorno --------------------------------
function loadEnv() {
  const candidates = [
    process.env.ENV_FILE,
    join(process.cwd(), '.env'),
    join(ROOT, '.env'),
    join(ROOT, '..', 'ia-backend-rag-entorno', '.env'),
  ].filter(Boolean);
  const file = candidates.find((f) => existsSync(f));
  const env = {};
  if (file) {
    for (const raw of readFileSync(file, 'utf8').split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#') || !line.includes('=')) continue;
      const i = line.indexOf('=');
      env[line.slice(0, i).trim()] = line.slice(i + 1).trim().replace(/^['"]|['"]$/g, '');
    }
  }
  return { env: { ...env, ...process.env }, file };
}

// ------------------------- Extract + chunking --------------------------
function cleanMarkdown(text) {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/^#{1,6}\s*/gm, '') // quita los marcadores de título
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// Divide el texto en fragmentos de ~chunkMin..chunkMax caracteres con
// solapamiento. Corta en fin de oración o, si no hay, en un espacio: nunca
// en el medio de una palabra.
export function chunkText(text, { chunkMin, chunkMax, overlap }) {
  const chunks = [];
  const n = text.length;
  let start = 0;
  while (start < n) {
    let end = Math.min(start + chunkMax, n);
    if (end < n) {
      const win = text.slice(start + chunkMin, end);
      let cut = -1;
      const marks = [...win.matchAll(/[.!?:;]\s|\n\n/g)];
      if (marks.length) {
        const last = marks[marks.length - 1];
        cut = start + chunkMin + last.index + last[0].length;
      } else {
        const sp = win.lastIndexOf(' ');
        if (sp >= 0) cut = start + chunkMin + sp + 1;
      }
      if (cut > 0) end = cut;
    }
    const piece = text.slice(start, end).trim();
    if (piece) chunks.push(piece);
    if (end >= n) break;
    // el siguiente fragmento arranca ~overlap caracteres antes, en inicio de palabra
    let next = end - overlap;
    while (next < end && !/\s/.test(text[next - 1] ?? ' ')) next++;
    start = next > start ? next : end;
  }
  return chunks;
}

// ------------------------------ OpenRouter -----------------------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function embedBatch(texts, env) {
  const base = env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1';
  let lastErr;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const res = await fetch(`${base}/embeddings`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.OPENROUTER_API_KEY}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': 'http://localhost',
          'X-Title': 'IA-Backend-RAG',
        },
        body: JSON.stringify({ model: CONFIG.model, input: texts }),
      });
      if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status} (reintentable)`);
      if (!res.ok) throw new Error(`OpenRouter respondió HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
      const json = await res.json();
      if (!Array.isArray(json.data) || json.data.length !== texts.length) {
        throw new Error(`Respuesta inesperada: se esperaban ${texts.length} embeddings`);
      }
      const data = [...json.data].sort((a, b) => a.index - b.index);
      for (const d of data) {
        if (!Array.isArray(d.embedding) || d.embedding.length !== CONFIG.dimensions) {
          throw new Error(`Dimensión inválida: ${d.embedding?.length} (esperada ${CONFIG.dimensions})`);
        }
      }
      return { object: json.object || 'list', data, model: json.model, usage: json.usage };
    } catch (err) {
      lastErr = err;
      if (attempt < 4 && /reintentable|fetch failed/i.test(err.message)) {
        await sleep(1000 * 2 ** (attempt - 1));
        continue;
      }
      break;
    }
  }
  throw lastErr;
}

// ------------------------------ Supabase -------------------------------
function sbHeaders(env, extra = {}) {
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  const h = { apikey: key, 'Content-Type': 'application/json', ...extra };
  if (!key.startsWith('sb_')) h.Authorization = `Bearer ${key}`; // las claves nuevas sb_ no son JWT
  return h;
}

// UUID determinista (v5-like) a partir de "fuente#número": hace el upsert idempotente
function chunkId(source, index) {
  const h = createHash('sha1').update(`${source}#${index}`).digest('hex');
  const variant = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const toPgVector = (arr) => `[${arr.join(',')}]`;

async function upsertRows(rows, env) {
  const url = `${env.SUPABASE_URL}/rest/v1/${CONFIG.table}?on_conflict=id`;
  const res = await fetch(url, {
    method: 'POST',
    headers: sbHeaders(env, { Prefer: 'resolution=merge-duplicates,return=minimal' }),
    body: JSON.stringify(rows),
  });
  if (!res.ok) throw new Error(`Supabase upsert HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
}

async function countBySource(source, env) {
  const params = new URLSearchParams({ select: 'id' });
  params.set('metadata->>source', `eq.${source}`);
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/${CONFIG.table}?${params}`, {
    headers: sbHeaders(env, { Prefer: 'count=exact', Range: '0-0' }),
  });
  if (!res.ok) throw new Error(`Supabase count HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const range = res.headers.get('content-range') || '';
  return Number(range.split('/')[1]);
}

async function semanticSearch(queryEmbedding, env) {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/match_documents`, {
    method: 'POST',
    headers: sbHeaders(env),
    body: JSON.stringify({
      query_embedding: toPgVector(queryEmbedding),
      match_threshold: 0.3,
      match_count: 3,
    }),
  });
  if (!res.ok) throw new Error(`match_documents HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return res.json();
}

// -------------------------------- Main ---------------------------------
async function main() {
  const source = basename(CONFIG.doc);
  const raw = readFileSync(CONFIG.doc, 'utf8');
  const text = cleanMarkdown(raw);
  const words = text.split(/\s+/).filter(Boolean).length;
  const chunks = chunkText(text, CONFIG);
  const lens = chunks.map((c) => c.length);
  console.log(`Documento: ${source} (${words} palabras, ${text.length} caracteres)`);
  console.log(
    `Fragmentos: ${chunks.length} | largo min/prom/max: ${Math.min(...lens)}/${Math.round(
      lens.reduce((a, b) => a + b, 0) / lens.length,
    )}/${Math.max(...lens)} | overlap objetivo: ${CONFIG.overlap}`,
  );
  if (DRY_RUN) {
    chunks.slice(0, 3).forEach((c, i) => console.log(`  [${i + 1}] ${c.slice(0, 90).replace(/\n/g, ' ')}...`));
    console.log('Modo --dry-run: no se llamó a ninguna API.');
    return;
  }

  const { env, file } = loadEnv();
  const needed = ['OPENROUTER_API_KEY', ...(NO_DB ? [] : ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'])];
  const missing = needed.filter((k) => !env[k] || /xxxx|TU_|ejemplo|tu-/i.test(env[k]));
  if (missing.length) {
    console.error(`Faltan variables en el .env (${file ?? 'no se encontró .env'}): ${missing.join(', ')}`);
    process.exit(1);
  }
  console.log(`Variables cargadas desde: ${file ?? 'entorno del sistema'}`);

  const sample = [];
  let totalTokens = 0;
  let loaded = 0;
  for (let b = 0; b * CONFIG.batchSize < chunks.length; b++) {
    const from = b * CONFIG.batchSize;
    const batch = chunks.slice(from, from + CONFIG.batchSize);
    const resp = await embedBatch(batch, env);
    totalTokens += resp.usage?.total_tokens ?? 0;

    const rows = [];
    batch.forEach((content, i) => {
      const index = from + i + 1; // chunk_index desde 1
      const emb = resp.data[i].embedding;
      const metadata = { source, chunk_index: index, char_count: content.length };
      rows.push({ id: chunkId(source, index), content, metadata, embedding: toPgVector(emb) });
      sample.push({
        content,
        metadata: { ...metadata, batch: b + 1, usage_scope: `batch de ${batch.length} fragmentos` },
        embedding_sample: emb.slice(0, 5),
        openrouter_raw_response: {
          object: resp.object,
          data: [{ object: 'embedding', index: resp.data[i].index, embedding: emb }],
          model: resp.model,
          usage: resp.usage,
        },
      });
    });

    if (!NO_DB) await upsertRows(rows, env);
    loaded += rows.length;
    console.log(
      `Lote ${b + 1}: ${batch.length} embeddings (${resp.usage?.total_tokens ?? '?'} tokens)` +
        (NO_DB ? '' : ' -> upsert OK'),
    );
  }

  writeFileSync(CONFIG.out, JSON.stringify(sample, null, 2) + '\n', 'utf8');
  console.log(`OK: ${basename(CONFIG.out)} generado con ${sample.length} fragmentos | modelo ${sample[0].openrouter_raw_response.model} | ${totalTokens} tokens`);

  if (NO_DB) return;
  const inDb = await countBySource(source, env);
  console.log(`Verificación: ${inDb} filas de "${source}" en ${CONFIG.table} (esperadas ${loaded}).`);
  if (inDb !== loaded) console.error('ATENCIÓN: el conteo no coincide.');

  const q = await embedBatch([CONFIG.testQuestion], env);
  const hits = await semanticSearch(q.data[0].embedding, env);
  console.log(`Búsqueda de prueba: "${CONFIG.testQuestion}"`);
  hits.forEach((h, i) =>
    console.log(`  ${i + 1}. similitud ${Number(h.similarity).toFixed(4)} | ${h.content.slice(0, 80).replace(/\n/g, ' ')}...`),
  );
}

// Solo corre main() si se ejecuta directamente (no al importar chunkText en pruebas)
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  });
}
