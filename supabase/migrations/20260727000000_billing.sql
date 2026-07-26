-- Billing: subscriptions + trial-abuse ledger.
--
-- Access is gated by an *entitlement* (a valid subscription), not the old
-- hand-managed allowlist. Stripe is the source of truth; these tables mirror its
-- state via signed webhooks. The `lumen-chat` Edge Function reads them on every
-- request, so a lapsed subscription is denied in real time.
--
-- Security posture matches the rest of the app: RLS ON, service-role only —
-- with ONE narrow exception: a user may read *their own* subscription row so the
-- UI can show status. Only the webhook (service role) ever writes.

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------------
-- One subscription row per user, mirrored from Stripe.
-- ---------------------------------------------------------------------------
create table if not exists public.subscriptions (
  user_id uuid primary key references auth.users(id) on delete cascade,
  email text not null,
  stripe_customer_id text unique,
  stripe_subscription_id text unique,
  status text not null default 'none',          -- trialing|active|past_due|canceled|unpaid|incomplete|incomplete_expired|none
  plan text,
  current_period_end timestamptz,
  cancel_at_period_end boolean not null default false,
  trial_end timestamptz,
  updated_at timestamptz not null default now()
);

create index if not exists subscriptions_email_idx on public.subscriptions(email);
create index if not exists subscriptions_customer_idx on public.subscriptions(stripe_customer_id);

alter table public.subscriptions enable row level security;

-- The only user-facing access anywhere in billing: read your OWN row.
-- (No insert/update/delete policy → writes are service-role only.)
drop policy if exists "read own subscription" on public.subscriptions;
create policy "read own subscription"
  on public.subscriptions for select
  to authenticated
  using (auth.uid() = user_id);

-- ---------------------------------------------------------------------------
-- Trial-abuse ledger. Records that a free trial was granted against a card
-- fingerprint and a normalized email — as SHA-256 HASHES only, never raw PII.
-- A returning hash means "no second free trial" (they can still subscribe).
-- ---------------------------------------------------------------------------
create table if not exists public.trial_grants (
  id uuid primary key default gen_random_uuid(),
  card_fingerprint_hash text,
  email_hash text not null,
  user_id uuid references auth.users(id) on delete set null,
  granted_at timestamptz not null default now()
);

-- Fast "have we seen this signal before?" lookups; uniqueness stops duplicates
-- on webhook retries.
create unique index if not exists trial_grants_fingerprint_uidx
  on public.trial_grants(card_fingerprint_hash) where card_fingerprint_hash is not null;
create unique index if not exists trial_grants_email_uidx
  on public.trial_grants(email_hash);

alter table public.trial_grants enable row level security;
-- No policies at all → service-role only, never reachable by users.
