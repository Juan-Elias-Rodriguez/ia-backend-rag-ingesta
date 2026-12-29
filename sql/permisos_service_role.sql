-- =====================================================================
-- permisos_service_role.sql
-- Complemento de schema_vectorial.sql (pre-entrega 2).
--
-- En este proyecto de Supabase la tabla creada desde el SQL Editor no
-- quedó con permisos para service_role, y la ingesta falló con:
--   HTTP 403 / código 42501: permission denied for table ai_knowledge_base
-- RLS no es la causa (service_role la ignora): faltaban los GRANT.
--
-- Se ejecuta una sola vez. Es idempotente.
-- =====================================================================
grant usage on schema public to service_role;
grant select, insert, update, delete on public.ai_knowledge_base to service_role;
