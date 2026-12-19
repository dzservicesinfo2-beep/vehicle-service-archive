-- Authorised review worklist only. Use inside the protected Data Centre.
-- Selects a deterministic five-record October pilot, newest invoice first.
-- Attachment metadata does not verify its content, access, or authenticity.
-- Do not publish the returned invoice references or mark them verified.
SELECT xero_invoice_id,supplier,invoice_number,invoice_date,currency,invoice_total,has_attachment
FROM public.data_centre_supplier_import_monitor
WHERE supplier='Advanced Autoparts' AND invoice_month='2026-10'
  AND monitor_status='awaiting_extraction' AND has_attachment=true
  AND source_lifecycle_blocked=false AND xero_status IN ('AUTHORISED','PAID')
  AND register_identity_incomplete=false AND possible_duplicate=false AND needs_reconciliation=false
  AND same_reference_records=1 AND open_case_count=0 AND invoice_date IS NOT NULL
  AND nullif(btrim(invoice_number),'') IS NOT NULL
ORDER BY invoice_date DESC,xero_invoice_id
LIMIT 5;
