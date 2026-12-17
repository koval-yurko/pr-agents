-- One row per offline eval run: the score gate compares a run with the last complete run of the base branch.
create table public.eval_runs (
  id uuid primary key default gen_random_uuid(),
  commit_sha text not null,
  branch text not null,
  event text not null,
  cases int not null,
  expected int not null,
  found int not null,
  matched int not null,
  false_positives int not null,
  recall numeric,
  precision numeric,
  cost_usd numeric not null,
  results jsonb not null,
  status text not null check (status in ('complete', 'error')),
  created_at timestamptz not null default now()
);

create index eval_runs_branch_status_created_idx on public.eval_runs (branch, status, created_at desc);

-- No policies: only the service role, which skips row-level security, can read or write.
alter table public.eval_runs enable row level security;
revoke all on public.eval_runs from anon, authenticated;
grant select, insert on public.eval_runs to service_role;
