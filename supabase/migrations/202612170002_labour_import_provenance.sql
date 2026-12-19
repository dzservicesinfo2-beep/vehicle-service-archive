alter table public.data_centre_labour
  add column source_workbook text,
  add column source_sheet text,
  add column source_row integer check (source_row > 0),
  add column classification_basis text,
  add column vehicle_year_basis text check (vehicle_year_basis in ('archive','registration_year','invoice','unknown')),
  add column vehicle_match_status text check (vehicle_match_status in ('matched','invoice_only','conflict','unassigned')),
  add column invoice_vat_rate numeric(5,2) check (invoice_vat_rate>=0);