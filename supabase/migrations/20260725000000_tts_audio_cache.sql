-- Persistent cache for ElevenLabs TTS audio.
-- Metadata lives here; the audio bytes live in the private "tts-audio-cache"
-- storage bucket. Only the Edge Function (service role) ever touches either.

create extension if not exists pgcrypto;

create table if not exists public.tts_audio_cache (
  id uuid primary key default gen_random_uuid(),
  cache_key text not null unique,
  text_hash text not null,
  language text not null check (language in ('de', 'en')),
  voice_id text not null,
  model_id text not null,
  storage_path text not null unique,
  mime_type text not null default 'audio/mpeg',
  byte_size bigint,
  hit_count bigint not null default 0,
  created_at timestamptz not null default now(),
  last_accessed_at timestamptz not null default now(),
  expires_at timestamptz
);

create index if not exists tts_audio_cache_last_accessed_idx
  on public.tts_audio_cache(last_accessed_at);

create index if not exists tts_audio_cache_expires_at_idx
  on public.tts_audio_cache(expires_at);

-- Atomic hit bump, called on every cache hit (avoids a read-modify-write race).
create or replace function public.tts_cache_touch(p_cache_key text)
returns void
language sql
as $$
  update public.tts_audio_cache
     set hit_count = hit_count + 1,
         last_accessed_at = now()
   where cache_key = p_cache_key;
$$;

-- Lock the table down. RLS on + no policies = no anon/authenticated access at
-- all; the Edge Function uses the service role, which bypasses RLS.
alter table public.tts_audio_cache enable row level security;

-- Private bucket for the generated audio. No public policies are created, so
-- objects are never publicly enumerable; the Edge Function reads/writes them
-- with the service role. (The function also self-heals this at runtime.)
insert into storage.buckets (id, name, public)
values ('tts-audio-cache', 'tts-audio-cache', false)
on conflict (id) do nothing;

-- ---------------------------------------------------------------------------
-- Retention / cleanup.
--
-- Run on a schedule (e.g. a daily cron or pg_cron job) — NOT on every request.
-- Deleting the storage.objects rows for this bucket removes the underlying
-- files, then we drop the matching metadata. Returns how many rows it purged.
--
--   select public.tts_cache_purge_expired();           -- expired rows + files
--   select public.tts_cache_purge_orphans();           -- files with no metadata
-- ---------------------------------------------------------------------------
create or replace function public.tts_cache_purge_expired()
returns bigint
language plpgsql
as $$
declare
  purged bigint;
begin
  -- Remove the audio objects for expired cache rows.
  delete from storage.objects o
   using public.tts_audio_cache c
   where o.bucket_id = 'tts-audio-cache'
     and o.name = c.storage_path
     and c.expires_at is not null
     and c.expires_at < now();

  -- Remove the expired metadata rows.
  delete from public.tts_audio_cache
   where expires_at is not null
     and expires_at < now();
  get diagnostics purged = row_count;

  return purged;
end;
$$;

-- Orphaned objects: files in the bucket with no metadata row pointing at them.
create or replace function public.tts_cache_purge_orphans()
returns bigint
language plpgsql
as $$
declare
  purged bigint;
begin
  delete from storage.objects o
   where o.bucket_id = 'tts-audio-cache'
     and not exists (
       select 1 from public.tts_audio_cache c where c.storage_path = o.name
     );
  get diagnostics purged = row_count;
  return purged;
end;
$$;
