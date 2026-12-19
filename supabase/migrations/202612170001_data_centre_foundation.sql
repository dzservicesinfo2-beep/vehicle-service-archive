-- Additive, empty Data Centre foundation. No changes to existing Archive tables.
create schema data_centre_private;
revoke all on schema data_centre_private from public, anon, authenticated;
grant usage on schema data_centre_private to authenticated;

create table public.data_centre_access (
  user_id uuid primary key references auth.users(id) on delete cascade,
  email text not null unique check (email in ('dzservicesinfo@yahoo.com','dzservicesinfo2@gmail.com'))
);
alter table public.data_centre_access enable row level security;
revoke all on public.data_centre_access from public, anon, authenticated;
grant select on public.data_centre_access to authenticated;

insert into public.data_centre_access (user_id,email)
select u.id,lower(u.email) from auth.users u
where lower(u.email) in ('dzservicesinfo@yahoo.com','dzservicesinfo2@gmail.com')
and u.email_confirmed_at is not null
and exists (select 1 from public.profiles p where p.auth_user_id=u.id and p.active and p.role in ('admin','employee'));
do $$ begin
  if (select count(*) from public.data_centre_access) <> 2 then
    raise exception 'Both approved accounts must exist and be active';
  end if;
end $$;

-- Non-exposed helper: read only the caller's current identity and active profile.
create function data_centre_private.can_access() returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from public.data_centre_access a
    join auth.users u on u.id=a.user_id
    where a.user_id=(select auth.uid())
      and lower(u.email)=a.email and u.email_confirmed_at is not null
      and not coalesce(u.is_anonymous,false)
      and exists (select 1 from public.profiles p
        where p.auth_user_id=a.user_id and p.active and p.role in ('admin','employee'))
  );
$$;
revoke all on function data_centre_private.can_access() from public, anon, authenticated;
grant execute on function data_centre_private.can_access() to authenticated;
create policy data_centre_own_access on public.data_centre_access for select to authenticated
using (user_id=(select auth.uid()) and (select data_centre_private.can_access()));

create table public.data_centre_labour (
  id uuid primary key default gen_random_uuid(),
  source_key text not null unique check (length(trim(source_key))>0),
  invoice_number text, invoice_date date,
  registration text, make text, model text, vehicle_year integer check (vehicle_year between 1886 and 2200),
  repair_description text not null check (length(trim(repair_description))>0),
  original_description text,
  customer_type text check (customer_type in ('private','commercial')),
  customer_name text,
  pricing_type text not null default 'unknown' check (pricing_type in ('hourly','fixed','unknown')),
  billed_hours numeric(12,4) check (billed_hours>=0),
  actual_hours numeric(12,4) check (actual_hours>=0),
  hourly_rate numeric(12,2) check (hourly_rate>=0),
  charge_ex_vat numeric(12,2), charge_inc_vat numeric(12,2),
  currency text not null default 'EUR' check (currency ~ '^[A-Z]{3}$'),
  created_at timestamptz not null default now()
);
create table public.data_centre_part_purchases (
  id uuid primary key default gen_random_uuid(),
  source_key text not null unique check (length(trim(source_key))>0),
  invoice_number text, purchase_date date,
  registration text, make text, model text, vehicle_year integer check (vehicle_year between 1886 and 2200),
  part_name text not null check (length(trim(part_name))>0),
  original_description text, supplier text,
  quantity numeric(12,4) check (quantity>0),
  unit_cost_inc_vat numeric(12,2),
  recommended_retail numeric(12,2), retail_vat_included boolean,
  currency text not null default 'EUR' check (currency ~ '^[A-Z]{3}$'),
  created_at timestamptz not null default now()
);
create table public.data_centre_part_sales (
  id uuid primary key default gen_random_uuid(),
  source_key text not null unique check (length(trim(source_key))>0),
  invoice_number text, sale_date date,
  registration text, make text, model text, vehicle_year integer check (vehicle_year between 1886 and 2200),
  part_name text not null check (length(trim(part_name))>0),
  original_description text, quantity numeric(12,4) check (quantity>0),
  unit_sold_ex_vat numeric(12,2), unit_sold_inc_vat numeric(12,2),
  currency text not null default 'EUR' check (currency ~ '^[A-Z]{3}$'),
  created_at timestamptz not null default now()
);
create table public.data_centre_part_matches (
  purchase_id uuid not null references public.data_centre_part_purchases(id),
  sale_id uuid not null references public.data_centre_part_sales(id),
  matched_quantity numeric(12,4) check (matched_quantity>0),
  match_method text not null check (match_method in ('manual','verified_import')),
  created_at timestamptz not null default now(),
  primary key (purchase_id,sale_id)
);
create index data_centre_labour_vehicle_idx on public.data_centre_labour(make,model,vehicle_year,repair_description,invoice_date desc);
create index data_centre_purchase_vehicle_idx on public.data_centre_part_purchases(make,model,vehicle_year,part_name,purchase_date desc);
create index data_centre_sale_vehicle_idx on public.data_centre_part_sales(make,model,vehicle_year,part_name,sale_date desc);
create index data_centre_labour_registration_idx on public.data_centre_labour(registration);
create index data_centre_purchase_registration_idx on public.data_centre_part_purchases(registration);
create index data_centre_sale_registration_idx on public.data_centre_part_sales(registration);
create index data_centre_matches_sale_idx on public.data_centre_part_matches(sale_id);
do $$ declare t text; begin
  foreach t in array array['data_centre_labour','data_centre_part_purchases','data_centre_part_sales','data_centre_part_matches'] loop
    execute format('alter table public.%I enable row level security',t);
    execute format('revoke all on public.%I from public, anon, authenticated',t);
    execute format('grant select,insert,update on public.%I to authenticated',t);
    execute format('create policy data_centre_read on public.%I for select to authenticated using ((select data_centre_private.can_access()))',t);
    execute format('create policy data_centre_insert on public.%I for insert to authenticated with check ((select data_centre_private.can_access()))',t);
    execute format('create policy data_centre_update on public.%I for update to authenticated using ((select data_centre_private.can_access())) with check ((select data_centre_private.can_access()))',t);
  end loop;
end $$;
