-- A rule for the root REVIEW.md that the Reviewer proposes from failed cases, until a person merges or rejects the pull request.
create table public.candidate_rules (
  id uuid primary key default gen_random_uuid(),
  repo text not null,
  kind text not null check (kind in ('skip', 'always_check')),
  text text not null,
  -- The failed cases behind the rule: failedCaseId, pr, url.
  support jsonb not null default '[]'::jsonb,
  status text not null default 'collecting' check (status in ('collecting', 'proposed', 'active', 'rejected', 'removing', 'removed')),
  pr integer,
  active_at timestamptz,
  last_matched_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index candidate_rules_repo_idx on public.candidate_rules (repo);
-- One open rule pull request for each repo.
create unique index candidate_rules_one_open_pr on public.candidate_rules (repo) where status in ('proposed', 'removing');

-- No policies: only the service role, which skips row-level security, can read or write.
alter table public.candidate_rules enable row level security;
revoke all on public.candidate_rules from anon, authenticated;
grant select, insert, update on public.candidate_rules to service_role;
