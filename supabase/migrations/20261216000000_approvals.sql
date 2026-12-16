-- 1 row for each completed Approvals evaluation. No foreign key: a row must be saved also when the run row is missing.
create table public.approvals_decisions (
  run_id uuid primary key,
  repo text not null,
  pr integer not null,
  head_sha text not null,
  mode text not null check (mode in ('enforce', 'observe')),
  conclusion text not null check (conclusion in ('success', 'failure', 'neutral', 'in_progress')),
  title text not null,
  -- The purposes of the rules that decided.
  rules text[] not null default '{}',
  seats_asked integer not null,
  seats_filled integer not null,
  -- The result of reviewer/code_review, for example 'pass/minimal' or 'none'.
  reviewer text not null,
  -- Set by a merged revert PR.
  reverted_at timestamptz,
  created_at timestamptz not null default now()
);

-- A revert looks for the last passing decision of a PR.
create index approvals_decisions_pr on public.approvals_decisions (repo, pr, created_at);

-- No policies: only the service role, which skips row-level security, can read or write.
alter table public.approvals_decisions enable row level security;
revoke all on public.approvals_decisions from anon, authenticated;
grant select, insert, update on public.approvals_decisions to service_role;
