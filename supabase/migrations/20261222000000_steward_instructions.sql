-- The Steward follows `@pr-agents fix <instruction>`: the watch keeps the instruction, the attempt the instruction it answers.
alter table public.steward_watches add column instruction text, add column instruction_id bigint;
alter table public.steward_attempts add column instruction_id bigint;

alter table public.steward_attempts drop constraint steward_attempts_kind_check;
alter table public.steward_attempts add constraint steward_attempts_kind_check
  check (kind in ('conflict', 'check', 'finding', 'comment', 'instruction', 'pause'));
alter table public.steward_attempts drop constraint steward_attempts_result_check;
alter table public.steward_attempts add constraint steward_attempts_result_check
  check (result in ('pushed', 'failed', 'explained', 'flaky', 'limit', 'dropped', 'steering', 'skipped'));
