-- Additive part price evidence fields. Original descriptions remain intact.
alter table public.data_centre_part_purchases
  add column source_system text,
  add column source_document_id text,
  add column source_line_ref text,
  add column vehicle_year_basis text check (vehicle_year_basis in ('archive','registration_year','invoice','unknown')),
  add column vehicle_match_status text check (vehicle_match_status in ('matched','invoice_only','conflict','unassigned')),
  add column unit_cost_ex_vat numeric(12,2),
  add column invoice_vat_rate numeric(5,2) check (invoice_vat_rate between 0 and 100),
  add column document_kind text not null default 'invoice' check (document_kind in ('invoice','credit_note','unknown'));
alter table public.data_centre_part_sales
  add column source_system text,
  add column source_document_id text,
  add column source_line_ref text,
  add column vehicle_year_basis text check (vehicle_year_basis in ('archive','registration_year','invoice','unknown')),
  add column vehicle_match_status text check (vehicle_match_status in ('matched','invoice_only','conflict','unassigned')),
  add column invoice_vat_rate numeric(5,2) check (invoice_vat_rate between 0 and 100),
  add column document_kind text not null default 'invoice' check (document_kind in ('invoice','credit_note','unknown'));
alter table public.data_centre_part_matches add column match_evidence text;
-- Source key remains unique. Keep credits outside the normal pricing reference.
-- No changes to Archive records or existing access policies.
