-- Internal historical document intake register, not a financial ledger.
create table public.data_centre_supplier_documents (
  xero_invoice_id uuid primary key,
  invoice_number text,
  supplier text not null,
  invoice_date date,
  currency text,
  invoice_total numeric(14,2),
  xero_status text,
  has_attachment boolean not null default false,
  hubdoc_url text,
  possible_duplicate boolean not null default false,
  import_status text not null default 'awaiting_original' check (import_status in ('awaiting_original','review','extracted','excluded')),
  original_reference text,
  created_at timestamptz not null default now()
);
alter table public.data_centre_supplier_documents enable row level security;
revoke all on public.data_centre_supplier_documents from public,anon,authenticated;
grant select on public.data_centre_supplier_documents to authenticated;
create policy data_centre_read on public.data_centre_supplier_documents for select to authenticated using ((select data_centre_private.can_access()));
create index data_centre_supplier_documents_queue_idx on public.data_centre_supplier_documents(import_status,supplier,invoice_date);
