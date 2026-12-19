-- Additive reconciliation metadata. Do not overwrite extracted invoice evidence.
alter table public.data_centre_supplier_documents
  add column source_updated_at timestamptz,
  add column last_checked_at timestamptz,
  add column needs_reconciliation boolean not null default false;
create table public.data_centre_supplier_document_revisions (
  id uuid primary key default gen_random_uuid(),
  xero_invoice_id uuid not null references public.data_centre_supplier_documents(xero_invoice_id),
  observed_at timestamptz not null default now(),
  previous_metadata jsonb not null,
  observed_metadata jsonb not null,
  unique (xero_invoice_id, observed_metadata)
);
alter table public.data_centre_supplier_document_revisions enable row level security;
revoke all on public.data_centre_supplier_document_revisions from public,anon,authenticated;
grant select on public.data_centre_supplier_document_revisions to authenticated;
create policy data_centre_read on public.data_centre_supplier_document_revisions for select to authenticated using ((select data_centre_private.can_access()));
-- The server-side importer uses a single transaction. Only service role can execute.
create function public.data_centre_sync_supplier_documents(batch jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare added integer; revised integer; total integer;
begin
  if jsonb_typeof(batch) is distinct from 'array' or jsonb_array_length(batch)>1000 then
    raise exception 'Invalid invoice batch';
  end if;
  -- Serialise imports to prevent overlapping runs from racing.
  perform pg_catalog.pg_advisory_xact_lock(724202617);
  if exists(select 1 from jsonb_to_recordset(batch) as x(xero_invoice_id uuid,supplier text,invoice_date date,currency text,invoice_total numeric,xero_status text)
    where x.xero_invoice_id is null or nullif(btrim(x.supplier),'') is null or x.invoice_date is null or x.currency is null or x.currency !~ '^[A-Z]{3}$' or x.invoice_total is null or nullif(btrim(x.xero_status),'') is null) then
    raise exception 'Invalid invoice record';
  end if;
  total:=jsonb_array_length(batch);
  if total <> (select count(distinct xero_invoice_id) from jsonb_to_recordset(batch) as x(xero_invoice_id uuid)) then raise exception 'Duplicate invoice IDs in batch';end if;
  with staged as (
    select * from jsonb_to_recordset(batch) as x(xero_invoice_id uuid,invoice_number text,supplier text,invoice_date date,currency text,invoice_total numeric,xero_status text,has_attachment boolean,hubdoc_url text,source_updated_at timestamptz,possible_duplicate boolean)
  ), added_rows as (
    insert into public.data_centre_supplier_documents(xero_invoice_id,invoice_number,supplier,invoice_date,currency,invoice_total,xero_status,has_attachment,hubdoc_url,source_updated_at,last_checked_at,possible_duplicate,import_status)
    select xero_invoice_id,invoice_number,supplier,invoice_date,currency,invoice_total,xero_status,coalesce(has_attachment,false),hubdoc_url,source_updated_at,now(),coalesce(possible_duplicate,false),
      case when xero_status in ('DELETED','VOIDED') then 'excluded' when coalesce(possible_duplicate,false) then 'review' else 'awaiting_original' end
    from staged on conflict(xero_invoice_id) do nothing returning 1
  ) select count(*) into added from added_rows;

  with staged as (
    select * from jsonb_to_recordset(batch) as x(xero_invoice_id uuid,invoice_number text,supplier text,invoice_date date,currency text,invoice_total numeric,xero_status text,has_attachment boolean,hubdoc_url text,source_updated_at timestamptz,possible_duplicate boolean)
  ), changed as (
    select d.xero_invoice_id,
      jsonb_build_object('invoice_number',d.invoice_number,'supplier',d.supplier,'invoice_date',d.invoice_date,'currency',d.currency,'invoice_total',d.invoice_total,'xero_status',d.xero_status,'has_attachment',d.has_attachment,'hubdoc_url',d.hubdoc_url,'source_updated_at',d.source_updated_at) as previous_metadata,
      jsonb_build_object('invoice_number',s.invoice_number,'supplier',s.supplier,'invoice_date',s.invoice_date,'currency',s.currency,'invoice_total',s.invoice_total,'xero_status',s.xero_status,'has_attachment',coalesce(s.has_attachment,false),'hubdoc_url',s.hubdoc_url,'source_updated_at',s.source_updated_at) as observed_metadata
    from staged s join public.data_centre_supplier_documents d using(xero_invoice_id)
    where (d.invoice_number,d.supplier,d.invoice_date,d.currency,d.invoice_total,d.xero_status,d.has_attachment,d.hubdoc_url)
      is distinct from (s.invoice_number,s.supplier,s.invoice_date,s.currency,s.invoice_total,s.xero_status,coalesce(s.has_attachment,false),s.hubdoc_url)
      or (d.source_updated_at is not null and s.source_updated_at is not null and d.source_updated_at<>s.source_updated_at)
  ), revisions as (
    insert into public.data_centre_supplier_document_revisions(xero_invoice_id,previous_metadata,observed_metadata)
    select xero_invoice_id,previous_metadata,observed_metadata from changed on conflict(xero_invoice_id,observed_metadata) do nothing returning xero_invoice_id
  ), flagged as (
    update public.data_centre_supplier_documents d set needs_reconciliation=true
    where d.xero_invoice_id in (select xero_invoice_id from revisions) returning 1
  ) select count(*) into revised from flagged;

  update public.data_centre_supplier_documents d set last_checked_at=now(),
    source_updated_at=coalesce(d.source_updated_at,s.source_updated_at),
    possible_duplicate=d.possible_duplicate or coalesce(s.possible_duplicate,false)
  from jsonb_to_recordset(batch) as s(xero_invoice_id uuid,source_updated_at timestamptz,possible_duplicate boolean)
  where d.xero_invoice_id=s.xero_invoice_id;
  return jsonb_build_object('received',total,'inserted',added,'new_revision_flags',revised);
end $$;
revoke all on function public.data_centre_sync_supplier_documents(jsonb) from public,anon,authenticated;
grant execute on function public.data_centre_sync_supplier_documents(jsonb) to service_role;
