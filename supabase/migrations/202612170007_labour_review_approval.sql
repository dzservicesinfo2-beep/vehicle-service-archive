-- Document-level acceptance of the historical labour guide, not a single prescribed time per task.
create table public.data_centre_labour_reviews (
 id uuid primary key default gen_random_uuid(),
 source_workbook text not null,
 source_sha256 text not null check (source_sha256 ~ '^[0-9a-f]{64}$'),
 approved_on date not null,
 decision text not null check (decision='approved_as_presented'),
 make_count integer not null check (make_count>0),
 model_count integer not null check (model_count>0),
 task_count integer not null check (task_count>0),
 excluded_worksheet text,
 approval_basis text not null,
 created_at timestamptz not null default now(),
 unique(source_sha256,approved_on,decision)
);
alter table public.data_centre_labour_reviews enable row level security;
revoke all on public.data_centre_labour_reviews from public,anon,authenticated;
grant select on public.data_centre_labour_reviews to authenticated;
create policy data_centre_read on public.data_centre_labour_reviews for select to authenticated using ((select data_centre_private.can_access()));
