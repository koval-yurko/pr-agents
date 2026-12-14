-- The findings of the Reviewer, their outcome after the PR closed, and the feedback of people.
-- run_id has no foreign key: a run row can be missing when Supabase was down at its start.
create table public.findings (
  repo text not null,
  pr integer not null,
  finding_id text not null,
  run_id uuid not null,
  severity text not null,
  category text not null,
  path text not null,
  line integer not null,
  title text not null,
  body text not null,
  -- Empty when the close run added the row: a thread does not show the reasoning.
  reasoning text,
  inline boolean not null,
  created_at timestamptz not null default now(),
  primary key (repo, pr, finding_id)
);

create table public.finding_outcomes (
  repo text not null,
  pr integer not null,
  finding_id text not null,
  run_id uuid not null,
  outcome text not null check (outcome in ('fixed', 'not_fixed', 'unclear')),
  reason text not null,
  merged boolean not null,
  judged_at timestamptz not null default now(),
  primary key (repo, pr, finding_id),
  foreign key (repo, pr, finding_id) references public.findings (repo, pr, finding_id)
);

create table public.feedback_events (
  github_id text primary key,
  repo text not null,
  pr integer not null,
  -- Empty for a command. No foreign key: feedback is also saved when its finding could not be saved.
  finding_id text,
  kind text not null check (kind in ('reaction', 'reply', 'command')),
  value text check (value in ('up', 'down')),
  body text,
  author text not null,
  permission text not null,
  trusted boolean not null,
  created_at timestamptz not null default now()
);

-- No policies: only the service role, which skips row-level security, can read or write.
alter table public.findings enable row level security;
alter table public.finding_outcomes enable row level security;
alter table public.feedback_events enable row level security;
revoke all on public.findings, public.finding_outcomes, public.feedback_events from anon, authenticated;
grant select, insert, update on public.findings, public.finding_outcomes, public.feedback_events to service_role;
