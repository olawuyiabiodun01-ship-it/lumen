-- Daily German Lesson — data model.
--
-- Turns LUMEN from a chatbot into a structured teacher: one CEFR-ordered word
-- per day, a rich (Claude-generated, cached) lesson, per-user daily assignment,
-- and a permanent vocabulary notebook with spaced repetition.
--
-- Same security posture as the rest of the app: RLS is ON with NO policies, so
-- these tables are reachable ONLY by the Edge Function's service-role key. A
-- `lesson_type` dimension (default 'word_of_day') runs through every table so
-- future lesson types (grammar/idiom/verb-of-week/…) slot in without a redesign.

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------------
-- 1. Curriculum spine — the curated, ORDERED word list. `seq` defines teaching
-- order so selection is never random and always builds on prior vocabulary.
-- ---------------------------------------------------------------------------
create table if not exists public.lesson_curriculum (
  id uuid primary key default gen_random_uuid(),
  seq integer not null,
  word text not null,
  lemma text not null,                 -- normalized base form, used for uniqueness
  part_of_speech text not null,        -- 'verb' | 'noun' | 'adjective' | 'adverb' | ...
  cefr_level text not null check (cefr_level in ('A1','A2','B1','B2','C1','C2')),
  category text,                        -- topic, e.g. 'movement', 'family'
  lesson_type text not null default 'word_of_day',
  active boolean not null default true,
  created_at timestamptz not null default now(),
  unique (lemma, lesson_type),
  unique (seq, lesson_type)
);

create index if not exists lesson_curriculum_seq_idx
  on public.lesson_curriculum(lesson_type, seq) where active;

-- ---------------------------------------------------------------------------
-- 2. Rich lesson content, generated once by Claude and cached here (stable and
-- paid for only once). `content` is the full structured lesson JSON.
-- ---------------------------------------------------------------------------
create table if not exists public.lesson_content (
  id uuid primary key default gen_random_uuid(),
  curriculum_id uuid not null references public.lesson_curriculum(id) on delete cascade,
  lesson_type text not null default 'word_of_day',
  content jsonb not null,
  content_version integer not null default 1,
  generated_at timestamptz not null default now(),
  unique (curriculum_id, lesson_type, content_version)
);

-- ---------------------------------------------------------------------------
-- 3. Per-user daily assignment + that day's scores. One row per user per local
-- date per lesson type. The unique constraint makes daily assignment idempotent
-- and race-safe, and keeps every past lesson available for review.
-- ---------------------------------------------------------------------------
create table if not exists public.user_daily_lesson (
  id uuid primary key default gen_random_uuid(),
  user_email text not null,
  lesson_date date not null,            -- the learner's LOCAL date, sent by the client
  curriculum_id uuid not null references public.lesson_curriculum(id) on delete cascade,
  lesson_type text not null default 'word_of_day',
  is_review boolean not null default false,
  quiz_score numeric,
  pronunciation_score numeric,
  grammar_score numeric,
  conversation_score numeric,
  overall_mastery numeric,
  created_at timestamptz not null default now(),
  unique (user_email, lesson_date, lesson_type)
);

create index if not exists user_daily_lesson_user_idx
  on public.user_daily_lesson(user_email, lesson_date desc);

-- ---------------------------------------------------------------------------
-- 4. Permanent vocabulary notebook + spaced-repetition state. One row per user
-- per word. This is the source of truth for the notebook, progress dashboard,
-- and review scheduling.
-- ---------------------------------------------------------------------------
create table if not exists public.user_vocab_progress (
  id uuid primary key default gen_random_uuid(),
  user_email text not null,
  curriculum_id uuid not null references public.lesson_curriculum(id) on delete cascade,
  status text not null default 'learning' check (status in ('learning','difficult','mastered')),
  pronunciation_accuracy numeric not null default 0,
  grammar_accuracy numeric not null default 0,
  vocab_recall numeric not null default 0,
  speaking_confidence numeric not null default 0,
  times_reviewed integer not null default 0,
  times_forgotten integer not null default 0,
  ease numeric not null default 2.3,       -- SM-2-style ease factor
  interval_days integer not null default 0,
  next_review_at date,
  first_seen_at timestamptz not null default now(),
  last_reviewed_at timestamptz,
  unique (user_email, curriculum_id)
);

create index if not exists user_vocab_progress_user_idx
  on public.user_vocab_progress(user_email);
create index if not exists user_vocab_progress_due_idx
  on public.user_vocab_progress(user_email, next_review_at);

-- ---------------------------------------------------------------------------
-- Lock everything down: RLS ON, no policies → service role only (matches the
-- rest of the app; the Edge Function bypasses RLS with the service key).
-- ---------------------------------------------------------------------------
alter table public.lesson_curriculum enable row level security;
alter table public.lesson_content enable row level security;
alter table public.user_daily_lesson enable row level security;
alter table public.user_vocab_progress enable row level security;

-- ---------------------------------------------------------------------------
-- Seed the curriculum with a curated, ordered A1 starter list (a few A2 at the
-- end). High-frequency words, ordered so lessons build naturally. Extend anytime
-- by inserting more rows with higher `seq` — no redeploy needed.
-- ---------------------------------------------------------------------------
insert into public.lesson_curriculum (seq, word, lemma, part_of_speech, cefr_level, category) values
  (10,  'sein',      'sein',      'verb',      'A1', 'core verbs'),
  (20,  'haben',     'haben',     'verb',      'A1', 'core verbs'),
  (30,  'gehen',     'gehen',     'verb',      'A1', 'movement'),
  (40,  'kommen',    'kommen',    'verb',      'A1', 'movement'),
  (50,  'machen',    'machen',    'verb',      'A1', 'core verbs'),
  (60,  'sagen',     'sagen',     'verb',      'A1', 'communication'),
  (70,  'sehen',     'sehen',     'verb',      'A1', 'perception'),
  (80,  'geben',     'geben',     'verb',      'A1', 'core verbs'),
  (90,  'finden',    'finden',    'verb',      'A1', 'core verbs'),
  (100, 'sprechen',  'sprechen',  'verb',      'A1', 'communication'),
  (110, 'essen',     'essen',     'verb',      'A1', 'food'),
  (120, 'trinken',   'trinken',   'verb',      'A1', 'food'),
  (130, 'wohnen',    'wohnen',    'verb',      'A1', 'daily life'),
  (140, 'arbeiten',  'arbeiten',  'verb',      'A1', 'daily life'),
  (150, 'lernen',    'lernen',    'verb',      'A1', 'daily life'),
  (160, 'das Haus',  'Haus',      'noun',      'A1', 'home'),
  (170, 'die Frau',  'Frau',      'noun',      'A1', 'people'),
  (180, 'der Mann',  'Mann',      'noun',      'A1', 'people'),
  (190, 'das Kind',  'Kind',      'noun',      'A1', 'people'),
  (200, 'der Tag',   'Tag',       'noun',      'A1', 'time'),
  (210, 'die Zeit',  'Zeit',      'noun',      'A1', 'time'),
  (220, 'das Wasser','Wasser',    'noun',      'A1', 'food'),
  (230, 'die Stadt', 'Stadt',     'noun',      'A1', 'places'),
  (240, 'die Schule','Schule',    'noun',      'A1', 'daily life'),
  (250, 'der Freund','Freund',    'noun',      'A1', 'people'),
  (260, 'gut',       'gut',       'adjective', 'A1', 'qualities'),
  (270, 'schlecht',  'schlecht',  'adjective', 'A1', 'qualities'),
  (280, 'gross',     'gross',     'adjective', 'A1', 'qualities'),
  (290, 'klein',     'klein',     'adjective', 'A1', 'qualities'),
  (300, 'schoen',    'schoen',    'adjective', 'A1', 'qualities'),
  (310, 'neu',       'neu',       'adjective', 'A1', 'qualities'),
  (320, 'alt',       'alt',       'adjective', 'A1', 'qualities'),
  (330, 'jung',      'jung',      'adjective', 'A1', 'qualities'),
  (340, 'schnell',   'schnell',   'adjective', 'A1', 'qualities'),
  (350, 'wichtig',   'wichtig',   'adjective', 'A1', 'qualities'),
  (360, 'brauchen',  'brauchen',  'verb',      'A2', 'core verbs'),
  (370, 'bleiben',   'bleiben',   'verb',      'A2', 'movement'),
  (380, 'verstehen', 'verstehen', 'verb',      'A2', 'communication'),
  (390, 'die Reise', 'Reise',     'noun',      'A2', 'travel'),
  (400, 'moeglich',  'moeglich',  'adjective', 'A2', 'qualities')
on conflict (lemma, lesson_type) do nothing;
