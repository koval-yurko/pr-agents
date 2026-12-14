-- The state of the Steward: which PRs it watches, what it tried, and what people did to its commits.
-- No foreign keys: a row must be saved also when the run row is missing.
create table public.steward_watches (
  repo text not null,
  pr integer not null,
  status text not null default 'watching' check (status in ('watching', 'stopped', 'closed')),
  by_person boolean not null default false,
  -- The start of the counts after a push by a person, and after `fix` or the label.
  person_at timestamptz not null default now(),
  person_sha text,
  fix_at timestamptz not null default now(),
  -- The status comment.
  comment_id bigint,
  created_at timestamptz not null default now(),
  primary key (repo, pr)
);

create table public.steward_attempts (
  repo text not null,
  pr integer not null,
  run_id uuid not null,
  key text not null,
  kind text not null check (kind in ('conflict', 'check', 'finding', 'pause')),
  result text not null check (result in ('pushed', 'failed', 'explained', 'flaky', 'limit', 'dropped')),
  head_sha text not null,
  commit_sha text,
  text text not null,
  created_at timestamptz not null default now(),
  primary key (repo, pr, run_id, key)
);

create table public.steward_signals (
  repo text not null,
  pr integer not null,
  commit_sha text not null,
  kind text not null check (kind in ('reverted', 'still_failing', 'rewritten')),
  at timestamptz not null default now(),
  primary key (repo, pr, commit_sha, kind)
);

-- No policies: only the service role, which skips row-level security, can read or write.
alter table public.steward_watches enable row level security;
alter table public.steward_attempts enable row level security;
alter table public.steward_signals enable row level security;
revoke all on public.steward_watches, public.steward_attempts, public.steward_signals from anon, authenticated;
grant select, insert, update on public.steward_watches, public.steward_attempts, public.steward_signals to service_role;
