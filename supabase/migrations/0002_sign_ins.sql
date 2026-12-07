-- Generated from src/lib/db/schema.ts by "npm run db:sql". Edit that file, not this one.
-- If you paste this into the Supabase SQL editor yourself, the two statements below record
-- that it has been applied, so the app does not try to apply it again.
create table if not exists schema_migrations (id text primary key, applied_at timestamptz not null default now());
alter table schema_migrations enable row level security;
insert into schema_migrations (id) values ('0002_sign_ins') on conflict do nothing;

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
