-- A Reviewer or Steward mistake that a trusted person showed, until a person confirms or rejects it in the Langfuse queue.
create table public.failed_cases (
  id uuid primary key default gen_random_uuid(),
  repo text not null,
  pr integer not null,
  source text not null check (source in ('wrong_finding', 'missed_comment', 'missed_fix', 'steward_fix')),
  -- Names the mistake inside the PR, so a second close adds no second row.
  key text not null,
  agent text not null check (agent in ('reviewer', 'steward')),
  finding_id text,
  base_sha text,
  head_sha text,
  title text not null,
  expected jsonb not null,
  evidence jsonb not null,
  review_trace_id text,
  trace_id text not null unique,
  -- Empty until the trace is in the Langfuse queue.
  queue_item_id text,
  status text not null default 'candidate' check (status in ('candidate', 'confirmed', 'rejected')),
  created_at timestamptz not null default now(),
  decided_at timestamptz,
  unique (repo, pr, source, key)
);

-- A confirmed failed case, as the replay of the score gate reads it.
create table public.eval_cases (
  id text primary key,
  failed_case_id uuid not null unique references public.failed_cases (id),
  agent text not null,
  repo text not null,
  pr integer not null,
  base_sha text not null,
  head_sha text not null,
  title text not null,
  bugs jsonb not null,
  not_bugs jsonb not null,
  created_at timestamptz not null default now()
);

-- No policies: only the service role, which skips row-level security, can read or write.
alter table public.failed_cases enable row level security;
alter table public.eval_cases enable row level security;
revoke all on public.failed_cases, public.eval_cases from anon, authenticated;
grant select, insert, update on public.failed_cases to service_role;
grant select, insert, delete on public.eval_cases to service_role;
