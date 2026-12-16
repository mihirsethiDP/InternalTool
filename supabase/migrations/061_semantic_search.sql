-- 061: semantic search (2026-12-14)
--
-- Every library passage gets a 384-number "meaning" vector, made by the
-- gte-small model that runs INSIDE Supabase Edge Functions (no outside
-- provider, no API key, no per-call cost). The chatbot embeds the question
-- the same way and asks for the passages closest in meaning, alongside the
-- existing word search. That catches paraphrases and Hinglish ("data
-- dashboard pe nahi aa raha" vs "plant stopped reporting") that word search
-- only matches once someone adds a synonym.
--
-- Safe to run more than once. Vectors are filled by the edge function's
-- 'embed-chunks' mode (the backfill script calls it; the app calls it after
-- every approval/edit). Until a passage has one, word search still finds it.
begin;

create extension if not exists vector with schema extensions;

alter table public.consolidated_doc_chunks
  add column if not exists embedding extensions.vector(384);

-- Cosine distance index. Small library (~3k passages), so HNSW defaults are fine.
create index if not exists cdc_embedding_idx
  on public.consolidated_doc_chunks
  using hnsw (embedding extensions.vector_cosine_ops);

-- Same output columns and the same device scoping as chat_retrieve, so the
-- edge function can merge the two lists. rank = cosine similarity (0..1).
create or replace function public.chat_retrieve_semantic(
  q_embedding extensions.vector(384),
  p_sensor_model_id uuid default null,
  p_category_id uuid default null,
  p_limit int default 8
)
returns table (
  document_id uuid,
  document_title text,
  section text,
  chunk_text text,
  rank real,
  match_kind text
)
language sql stable
set search_path = public, extensions
as $$
  select cd.id as document_id,
         (coalesce(mk.name, '') || ' ' || coalesce(sm.model_no, '')) as document_title,
         c.section,
         c.chunk_text,
         (1 - (c.embedding <=> q_embedding))::real as rank,
         'semantic'::text as match_kind
  from public.consolidated_doc_chunks c
  join public.consolidated_docs cd on cd.id = c.consolidated_doc_id
  join public.sensor_models sm on sm.id = cd.sensor_model_id
  left join public.sensor_makes mk on mk.id = sm.make_id
  where c.embedding is not null
    and cd.deleted_at is null
    and (p_sensor_model_id is null or sm.id = p_sensor_model_id)
    and (p_category_id is null or sm.category_id = p_category_id)
  order by c.embedding <=> q_embedding
  limit greatest(1, least(p_limit, 30));
$$;
grant execute on function public.chat_retrieve_semantic(extensions.vector, uuid, uuid, int) to anon, authenticated;

-- Progress check for the admin/backfill: how many passages still lack a vector.
create or replace function public.semantic_index_status()
returns table (total bigint, missing bigint)
language sql stable as $$
  select count(*), count(*) filter (where embedding is null) from public.consolidated_doc_chunks;
$$;
grant execute on function public.semantic_index_status() to authenticated;

commit;
