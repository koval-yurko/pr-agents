-- 1 row for each agent run. Later epics add their own result tables that point to runs.id.
create table public.runs (
  id uuid primary key,
  repo text not null,
  pr integer not null,
  agent text not null check (agent in ('reviewer', 'steward', 'approvals')),
  trigger text not null,
  head_sha text not null,
  agent_version text not null,
  model text not null,
  level text,
  review_md_hash text,
  trace_id text not null,
  cap_usd numeric not null check (cap_usd >= 0),
  status text not null default 'running'
    check (status in ('running', 'done', 'cap_reached', 'failed', 'cancelled', 'invalid_result')),
  cost_usd numeric check (cost_usd >= 0),
  cost_estimated boolean not null default false,
  started_at timestamptz not null default now(),
  finished_at timestamptz
);
create index runs_repo_started_at on public.runs (repo, started_at);

-- No policies: only the service role, which skips row-level security, can read or write.
alter table public.runs enable row level security;
revoke all on public.runs from anon, authenticated;
grant select, insert, update on public.runs to service_role;

-- A running job counts as its full cap. After 2 hours without a result it was cancelled before it started.
create function public.month_cost(p_repo text) returns numeric
language sql stable set search_path = '' as $$
  select coalesce(sum(coalesce(cost_usd,
    case when started_at > now() - interval '2 hours' then cap_usd else 0 end)), 0)
  from public.runs
  where repo = p_repo
    and started_at >= date_trunc('month', now() at time zone 'utc') at time zone 'utc'
$$;
revoke execute on function public.month_cost(text) from public, anon, authenticated;
grant execute on function public.month_cost(text) to service_role;
