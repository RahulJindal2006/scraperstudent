/**
 * Database schema, as ordered migrations.
 *
 * This is the single source of truth. `npm run db:sql` writes the same SQL to
 * supabase/migrations/ for people who prefer to paste it into the Supabase SQL editor.
 *
 * Every table has row level security switched on with no policies. The app talks to
 * Postgres directly from the server (never through Supabase's public REST API), so the
 * effect is that the anon / authenticated API roles can read nothing at all.
 * Per-user privacy is enforced in the server code: every query filters on user_id.
 */

export type Migration = { id: string; sql: string };

const init = /* sql */ `
create extension if not exists pg_trgm;

create table if not exists app_users (
  id uuid primary key,
  email text,
  created_at timestamptz not null default now()
);

-- One row per user per provider. The key is AES-256-GCM encrypted by the app.
create table if not exists provider_keys (
  user_id uuid not null references app_users(id) on delete cascade,
  provider text not null,
  enc_key text not null,
  key_hint text,
  status text not null default 'untested',      -- untested | ok | limited | error
  plan text,
  message text,
  credits jsonb,
  capabilities jsonb,
  last_tested_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (user_id, provider)
);

create table if not exists user_settings (
  user_id uuid primary key references app_users(id) on delete cascade,
  settings jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

-- People the user has already emailed. Nobody here may appear in any run.
create table if not exists already_contacted (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references app_users(id) on delete cascade,
  email text not null,                 -- normalised: trimmed, lower-case, no mailto:
  name text,
  name_key text,                       -- "first last", lower-case, no accents
  company text,
  company_domain text,                 -- from the address, null for webmail
  linkedin_url text,
  linkedin_key text,                   -- "in/slug"
  source text not null,                -- pasted | file | marked
  source_detail text,                  -- file name, or the run it was marked in
  created_at timestamptz not null default now(),
  unique (user_id, email)
);
create index if not exists already_contacted_linkedin_idx on already_contacted (user_id, linkedin_key);
create index if not exists already_contacted_name_idx on already_contacted (user_id, name_key, company_domain);
create index if not exists already_contacted_domain_idx on already_contacted (user_id, company_domain);

-- Public H-1B data, shared by all users (it is government open data).
create table if not exists h1b_employers (
  id bigserial primary key,
  name text not null,
  name_key text not null,              -- normalised legal name
  base_key text not null,              -- name_key minus generic trailing words
  state text,
  fiscal_year int not null,
  approvals int not null default 0,
  denials int not null default 0,
  source text not null,                -- USCIS | DOL LCA | DEMO
  unique (name_key, source, fiscal_year)
);
create index if not exists h1b_name_key_idx on h1b_employers (name_key);
create index if not exists h1b_base_key_idx on h1b_employers (base_key);
create index if not exists h1b_name_trgm_idx on h1b_employers using gin (name_key gin_trgm_ops);

-- Per-user contact cache. A person is paid for at most once per user.
create table if not exists people (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references app_users(id) on delete cascade,
  kind text not null default 'person', -- person | generic (shared inbox)
  full_name text,
  first_name text,
  last_name text,
  last_obf text,                       -- e.g. "Hu***n" when a source hides the surname
  name_key text,
  title text,
  company_name text,
  company_domain text,
  linkedin_url text,
  linkedin_key text,
  location text,
  city text,
  state text,
  country text,
  email text,
  email_source text,                   -- provider that supplied the address
  email_provider_status text,          -- what that provider said about it
  email_inferred boolean not null default false,
  email_check text,                    -- Verified | Likely | Risky | Invalid | Guessed – unverified
  email_flags jsonb not null default '[]'::jsonb,
  verify_source text,
  verify_status text,
  verified_at timestamptz,
  email_attempts jsonb not null default '{}'::jsonb,  -- provider -> { at, result }
  provider_ids jsonb not null default '{}'::jsonb,    -- provider -> their id for this person
  sources jsonb not null default '[]'::jsonb,         -- providers that listed this person
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists people_linkedin_idx on people (user_id, linkedin_key);
create index if not exists people_name_idx on people (user_id, name_key, company_domain);
create index if not exists people_email_idx on people (user_id, email);
create index if not exists people_domain_idx on people (user_id, company_domain);
create index if not exists people_provider_ids_idx on people using gin (provider_ids jsonb_path_ops);

create table if not exists runs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references app_users(id) on delete cascade,
  request_text text not null,
  plan jsonb not null,
  plan_name text not null,
  plan_notes jsonb not null default '[]'::jsonb,
  status text not null default 'draft',   -- draft | queued | running | completed | cancelled | failed
  stage text,
  find_more boolean not null default false,
  parent_run_id uuid,
  estimate jsonb,
  caps jsonb not null default '{}'::jsonb,           -- provider -> hard credit cap
  counts jsonb not null default '{}'::jsonb,
  disabled jsonb not null default '{}'::jsonb,        -- "provider:capability" -> reason
  state jsonb not null default '{}'::jsonb,           -- small bookkeeping between background steps
  cancel_requested boolean not null default false,
  lease_until timestamptz,
  wake_at timestamptz,
  error text,
  is_demo boolean not null default false,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz
);
create index if not exists runs_user_idx on runs (user_id, created_at desc);

create table if not exists run_companies (
  run_id uuid not null references runs(id) on delete cascade,
  domain text not null,
  name text not null,
  hq_country text,
  headcount int,
  industry text,
  company_type text,
  source text,
  order_idx int not null default 0,
  status text not null default 'active',  -- active | excluded
  exclude_reason text,
  sponsorship_label text,
  sponsorship_evidence text,
  sponsorship jsonb,
  people_done boolean not null default false,
  inbox_done boolean not null default false,
  primary key (run_id, domain)
);

create table if not exists run_contacts (
  id uuid primary key default gen_random_uuid(),
  run_id uuid not null references runs(id) on delete cascade,
  user_id uuid not null references app_users(id) on delete cascade,
  person_id uuid not null references people(id) on delete cascade,
  company_domain text not null,
  -- candidate: found, not yet checked
  -- reserve:   passed the checks, held back by the per-company cap or the target
  -- selected:  chosen for an email lookup
  -- found | no_email | skipped | removed: final states
  status text not null default 'candidate',
  title_score int not null default 0,
  title_group text,
  skip_stage text,                      -- E (before credits) | G (final check)
  skip_type text,                       -- email | linkedin | name_domain | pattern | possible_name | company | found_before
  skip_reason text,
  matched_entry text,
  can_include boolean not null default false,
  forced boolean not null default false,
  no_email_reason text,
  checked boolean not null default false,   -- email labelled (and verified if possible) in this run
  sponsorship_label text,
  fit text,
  fit_reason text,
  fit_source text,
  outreach_status text not null default 'Not contacted',
  date_emailed text,
  notes text,
  created_at timestamptz not null default now(),
  unique (run_id, person_id)
);
create index if not exists run_contacts_run_idx on run_contacts (run_id, status);
create index if not exists run_contacts_person_idx on run_contacts (user_id, person_id);

create table if not exists credit_ledger (
  id bigserial primary key,
  user_id uuid not null references app_users(id) on delete cascade,
  run_id uuid references runs(id) on delete set null,
  provider text not null,
  action text not null,                 -- company_search | people_search | email | verify | inbox
  credits double precision not null,
  person_id uuid,
  detail text,
  created_at timestamptz not null default now()
);
create index if not exists credit_ledger_run_idx on credit_ledger (run_id, provider);

create table if not exists run_logs (
  id bigserial primary key,
  run_id uuid not null references runs(id) on delete cascade,
  level text not null default 'info',   -- info | warn | error
  stage text,
  message text not null,
  created_at timestamptz not null default now()
);
create index if not exists run_logs_run_idx on run_logs (run_id, id);

-- Results of provider calls, so the same question is never paid for twice.
create table if not exists search_cache (
  user_id uuid not null references app_users(id) on delete cascade,
  provider text not null,
  kind text not null,
  cache_key text not null,
  result jsonb not null,
  created_at timestamptz not null default now(),
  primary key (user_id, provider, kind, cache_key)
);

-- Lookups that answer later through a webhook (SignalHire).
create table if not exists provider_callbacks (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references app_users(id) on delete cascade,
  run_id uuid references runs(id) on delete cascade,
  provider text not null,
  token text not null unique,
  request_id text,
  items jsonb not null default '[]'::jsonb,   -- [{ item, personId }]
  status text not null default 'pending',     -- pending | received | expired
  payload jsonb,
  created_at timestamptz not null default now(),
  received_at timestamptz
);
create index if not exists provider_callbacks_run_idx on provider_callbacks (run_id, status);

alter table app_users enable row level security;
alter table provider_keys enable row level security;
alter table user_settings enable row level security;
alter table already_contacted enable row level security;
alter table h1b_employers enable row level security;
alter table people enable row level security;
alter table runs enable row level security;
alter table run_companies enable row level security;
alter table run_contacts enable row level security;
alter table credit_ledger enable row level security;
alter table run_logs enable row level security;
alter table search_cache enable row level security;
alter table provider_callbacks enable row level security;
`;

const signIns = /* sql */ `
-- How each account was connected: a pasted key, or a sign-in on the provider's own site.
-- For a sign-in, enc_key holds the encrypted access and refresh tokens instead of a key.
alter table provider_keys add column if not exists auth_type text not null default 'key';

-- The app's registration with each provider's sign-in server, one per return address.
-- Shared by all users and holds no personal data. Encrypted because it can hold a client secret.
create table if not exists oauth_clients (
  provider text not null,
  redirect_uri text not null,
  enc_client text not null,
  created_at timestamptz not null default now(),
  primary key (provider, redirect_uri)
);

-- A sign-in that has started but not finished. Deleted when it finishes or goes stale.
create table if not exists oauth_pending (
  state text primary key,
  user_id uuid not null references app_users(id) on delete cascade,
  provider text not null,
  redirect_uri text not null,
  enc_verifier text not null,
  created_at timestamptz not null default now()
);
create index if not exists oauth_pending_created_idx on oauth_pending (created_at);

alter table oauth_clients enable row level security;
alter table oauth_pending enable row level security;
`;

export const MIGRATIONS: Migration[] = [
  { id: "0001_init", sql: init },
  { id: "0002_sign_ins", sql: signIns },
];
