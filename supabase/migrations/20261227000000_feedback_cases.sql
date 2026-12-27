-- A trusted `@pr-agents feedback` note is a failed-case candidate. Its agent is empty: the person in the queue decides it.
alter table public.failed_cases drop constraint failed_cases_source_check;
alter table public.failed_cases add constraint failed_cases_source_check
  check (source in ('wrong_finding', 'missed_comment', 'missed_fix', 'steward_fix', 'feedback'));
alter table public.failed_cases alter column agent drop not null;
