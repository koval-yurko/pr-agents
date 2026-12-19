alter table public.approvals_decisions add column classifiers jsonb, add column dismissed_at timestamptz;
-- the inline check of 20261220000000_eval_runs_agent.sql has the default name <table>_<column>_check
alter table public.eval_runs drop constraint eval_runs_agent_check;
alter table public.eval_runs add constraint eval_runs_agent_check check (agent in ('reviewer', 'steward', 'approvals'));
