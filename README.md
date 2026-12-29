# IA-Backend-RAG: pipeline de ingesta y carga masiva de embeddings

Pre-entrega 3 del curso "Integrá IA en tu backend con pgvector (RAG)".
Toma un manual técnico, lo fragmenta, genera los embeddings por lotes con OpenRouter y los carga en Supabase (pgvector). El resultado queda documentado en [`ingestion_sample.json`](ingestion_sample.json).

## Estructura

| Archivo | Para qué sirve |
|---|---|
| `docs/manual_pgvector_rag.md` | Documento técnico de origen (1319 palabras) |
| `scripts/ingesta.mjs` | Pipeline ETL: fragmenta, genera embeddings, hace upsert y escribe el JSON |
| `ingestion_sample.json` | Evidencia: 15 fragmentos con su vector real |
| `sql/permisos_service_role.sql` | `GRANT` necesarios para que `service_role` escriba en la tabla |
| `.env.example` | Plantilla de variables, sin claves |

## Cómo funciona

1. **Extract:** lee el Markdown y quita los marcadores de título.
2. **Chunking:** fragmentos de hasta 700 caracteres (rango pedido: 500-800) con un solapamiento de unos 100 caracteres. Corta en fin de oración o, si no hay, en un espacio: nunca en medio de una palabra.
3. **Embeddings por lotes:** 10 fragmentos por solicitud a `POST /api/v1/embeddings` con el modelo `text-embedding-3-small` (1536 dimensiones). Reintenta con espera creciente ante errores 429 y 5xx, y valida que cada vector tenga 1536 valores.
4. **Carga masiva:** `upsert` en `ai_knowledge_base` en lotes de 10 filas. El `id` es un UUID determinista (fuente + número de fragmento), así que correr el script otra vez actualiza las filas en lugar de duplicarlas. Se guarda siempre el texto original junto al vector.
5. **Evidencia y verificación:** escribe `ingestion_sample.json`, cuenta las filas cargadas y hace una búsqueda semántica de prueba con `match_documents`.

```bash
node scripts/ingesta.mjs              # ingesta completa
node scripts/ingesta.mjs --dry-run    # solo fragmenta, sin llamar a ninguna API
node scripts/ingesta.mjs --no-db      # embeddings + JSON, sin cargar a Supabase
```

Necesita Node 18 o superior y las variables `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` y `OPENROUTER_API_KEY` en un `.env` (ver `.env.example`). El script nunca imprime las claves.

## Resultado de la ejecución real

```
Documento: manual_pgvector_rag.md (1319 palabras, 8077 caracteres)
Fragmentos: 15 | largo min/prom/max: 452/627/679 | overlap objetivo: 100
Lote 1: 10 embeddings (1569 tokens) -> upsert OK
Lote 2: 5 embeddings (741 tokens) -> upsert OK
OK: ingestion_sample.json generado con 15 fragmentos | modelo text-embedding-3-small | 2310 tokens
Verificación: 15 filas de "manual_pgvector_rag.md" en ai_knowledge_base (esperadas 15).
Búsqueda de prueba: "¿Qué diferencia hay entre IVFFlat y HNSW?"
  1. similitud 0.4979 | ajustar la cantidad de listas y de sondas. HNSW, en cambio, construye un grafo j...
  2. similitud 0.4109 | ni entregar al modelo de lenguaje el contenido que encontró. 4. Índices para bú...
```

La búsqueda devuelve en primer lugar el fragmento que explica la diferencia entre IVFFlat y HNSW, lo que confirma que los vectores guardados son reales y que `match_documents` funciona de punta a punta.

## Formato de `ingestion_sample.json`

Array de 15 objetos. Cada uno tiene:

- `content`: texto del fragmento.
- `metadata`: `source`, `chunk_index` (desde 1), `char_count`, `batch` y `usage_scope`.
- `embedding_sample`: los primeros 5 valores del vector.
- `openrouter_raw_response`: la respuesta de OpenRouter para ese fragmento (`object`, `data` con el vector completo de 1536 dimensiones, `model` y `usage`).

## Notas honestas

- **Tokens por lote:** los embeddings se piden en lotes de 10, así que el campo `usage` de cada fragmento es el uso de todo su lote, no el de un fragmento solo. Por eso cada `metadata` indica `usage_scope`. Además, para armar un objeto por fragmento tomé la respuesta del lote y dejé solo la entrada de ese fragmento en `data`.
- **Nombre del modelo:** el campo `model` es el que devolvió la API: `text-embedding-3-small`.
- **Permisos:** la primera ejecución falló con `permission denied for table ai_knowledge_base` (código 42501). Faltaban los permisos de `service_role` en la tabla; se arregló con `sql/permisos_service_role.sql`.
- **Último fragmento:** el último fragmento tiene 452 caracteres, un poco menos que el mínimo de 500, porque es el final del documento.

## Uso de IA

Hice este trabajo con ayuda de Claude: el documento técnico de origen y el script se redactaron con su ayuda, y la ejecución real contra OpenRouter y Supabase la corrí yo en mi computadora.

## Seguridad

Este repositorio no contiene claves ni credenciales: `.env` está en `.gitignore` y `ingestion_sample.json` solo guarda texto, metadatos y vectores.
