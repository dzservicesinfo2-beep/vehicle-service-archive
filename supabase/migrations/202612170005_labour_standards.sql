-- Preserve original labour records while suppressing unidentifiable records from the guide.
alter table public.data_centre_labour add column guide_excluded boolean not null default false;
alter table public.data_centre_labour add column guide_exclusion_reason text;
update public.data_centre_labour
set guide_excluded=true, guide_exclusion_reason='Vehicle make and model unconfirmed; excluded by manager'
where invoice_number='155' and regexp_replace(upper(registration),'[^A-Z0-9]','','g')='215D4449'
and coalesce(trim(make),'')='' and coalesce(trim(model),'')='';
-- Append-only approved standards. The review workbook does not yet contain approvals.
-- A NULL year represents a model-wide standard, not evidence that all years take identical time.
create table public.data_centre_labour_standards (
  id uuid primary key default gen_random_uuid(),
  source_key text not null unique check (length(trim(source_key))>0),
  make text not null check (length(trim(make))>0),
  model text not null check (length(trim(model))>0),
  repair_description text not null check (length(trim(repair_description))>0),
  vehicle_year integer check (vehicle_year between 1886 and 2200),
  standard_hours numeric(12,4),
  decision text not null check (decision in ('approved','withdrawn')),
  approved_on date not null,
  source_reference text not null check (length(trim(source_reference))>0),
  created_at timestamptz not null default now(),
  check ((decision='approved' and standard_hours is not null and standard_hours>0) or (decision='withdrawn' and standard_hours is null))
);
alter table public.data_centre_labour_standards enable row level security;
revoke all on public.data_centre_labour_standards from public,anon,authenticated;
grant select on public.data_centre_labour_standards to authenticated;
create policy data_centre_read on public.data_centre_labour_standards for select to authenticated using ((select data_centre_private.can_access()));
create index data_centre_standards_lookup_idx on public.data_centre_labour_standards(lower(make),lower(model),lower(repair_description),vehicle_year,approved_on desc,created_at desc);
