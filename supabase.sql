create table if not exists public.scopelock_state (
  id integer primary key check (id = 1),
  revision bigint not null default 0,
  data jsonb not null
);
alter table public.scopelock_state enable row level security;
revoke all on public.scopelock_state from anon, authenticated;
grant select, insert, update on public.scopelock_state to service_role;
