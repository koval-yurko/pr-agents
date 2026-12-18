alter table public.eval_runs add column agent text not null default 'reviewer' check (agent in ('reviewer', 'steward'));
create index eval_runs_agent_branch_status_created_idx on public.eval_runs (agent, branch, status, created_at desc);
