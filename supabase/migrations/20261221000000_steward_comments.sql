-- The Steward acts on human review comments: the attempt keeps the newest person comment that it saw.
alter table public.steward_attempts add column comment_id bigint;

alter table public.steward_attempts drop constraint steward_attempts_kind_check;
alter table public.steward_attempts add constraint steward_attempts_kind_check
  check (kind in ('conflict', 'check', 'finding', 'comment', 'pause'));
