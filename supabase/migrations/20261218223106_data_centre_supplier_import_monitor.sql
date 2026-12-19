-- Read-only supplier import monitoring. Exactly one row per Xero supplier-register ID.
-- Statuses reflect recorded evidence, not proof of Hubdoc completeness.
CREATE VIEW public.data_centre_supplier_import_monitor WITH(security_invoker=true) AS
WITH documents AS (
  SELECT d.*,
    data_centre_private.supplier_import_norm(d.supplier) AS supplier_key,
    data_centre_private.supplier_import_norm(d.invoice_number) AS reference_key,
    CASE WHEN data_centre_private.supplier_import_norm(d.invoice_number)='' THEN 0
      ELSE count(*) OVER(PARTITION BY data_centre_private.supplier_import_norm(d.supplier),data_centre_private.supplier_import_norm(d.invoice_number)) END AS same_reference_records
  FROM public.data_centre_supplier_documents d
),
active_stage AS (
  SELECT id,xero_invoice_id,revision_no,staged_at,source_sha256,invoice_payload
  FROM public.data_centre_supplier_import_revision_queue WHERE is_current
),
case_counts AS (
  SELECT c.xero_invoice_id,count(*) AS open_case_count
  FROM public.data_centre_supplier_reconciliation_cases c
  WHERE NOT EXISTS(SELECT 1 FROM public.data_centre_supplier_reconciliation_resolutions r WHERE r.case_id=c.id)
  GROUP BY c.xero_invoice_id
),
stage_purchase_counts AS (
  SELECT p.supplier_import_stage_id,count(*) AS stage_purchase_rows,array_agg(p.id ORDER BY p.id) AS stage_purchase_ids
  FROM public.data_centre_part_purchases p WHERE p.supplier_import_stage_id IS NOT NULL GROUP BY p.supplier_import_stage_id
),
register_purchase_counts AS (
  SELECT p.supplier_register_id,count(*) AS linked_purchase_rows
  FROM public.data_centre_part_purchases p WHERE p.supplier_register_id IS NOT NULL GROUP BY p.supplier_register_id
),
reference_purchase_counts AS (
  SELECT data_centre_private.supplier_import_norm(p.supplier) AS supplier_key,data_centre_private.supplier_import_norm(p.invoice_number) AS reference_key,count(*) AS reference_purchase_rows
  FROM public.data_centre_part_purchases p
  WHERE data_centre_private.supplier_import_norm(p.supplier)<>'' AND data_centre_private.supplier_import_norm(p.invoice_number)<>''
  GROUP BY 1,2
),
xero_purchase_counts AS (
  SELECT p.source_document_id,count(*) AS xero_source_rows FROM public.data_centre_part_purchases p
  WHERE p.source_system='xero' AND p.source_document_id IS NOT NULL GROUP BY p.source_document_id
),
evidence AS (
  SELECT d.xero_invoice_id,d.supplier,d.invoice_number,d.invoice_date,to_char(d.invoice_date,'YYYY-MM') AS invoice_month,
    d.currency,d.invoice_total,d.import_status,d.has_attachment,d.possible_duplicate,d.needs_reconciliation,d.last_checked_at,d.same_reference_records,
    s.id AS current_stage_id,s.revision_no,s.staged_at,
    o.reviewed_at AS original_reviewed_at,r.stage_id AS receipt_stage_id,r.posted_at AS receipt_posted_at,
    coalesce(r.purchase_row_count,0) AS receipt_purchase_rows,
    coalesce(sp.stage_purchase_rows,0) AS verified_stage_purchase_rows,
    coalesce(rp.linked_purchase_rows,0) AS linked_purchase_rows,
    coalesce(refp.reference_purchase_rows,0) AS reference_purchase_rows,
    coalesce(xp.xero_source_rows,0) AS xero_source_rows,
    coalesce(c.open_case_count,0) AS open_case_count,
    (d.reference_key='' OR d.supplier_key='' OR d.invoice_date IS NULL OR coalesce(d.currency,'') !~ '^[A-Z]{3}$' OR d.invoice_total IS NULL) AS register_identity_incomplete,
    (s.id IS NOT NULL AND (
      data_centre_private.supplier_import_norm(s.invoice_payload->>'supplier') IS DISTINCT FROM d.supplier_key OR
      data_centre_private.supplier_import_norm(s.invoice_payload->>'invoice_number') IS DISTINCT FROM d.reference_key OR
      s.invoice_payload->>'invoice_date' IS DISTINCT FROM to_char(d.invoice_date,'YYYY-MM-DD') OR
      s.invoice_payload->>'currency' IS DISTINCT FROM d.currency OR
      data_centre_private.supplier_import_decimal(s.invoice_payload->>'invoice_total_inc_vat',2) IS DISTINCT FROM d.invoice_total
    )) AS current_stage_metadata_conflict,
    (r.stage_id IS NOT NULL AND (
      r.stage_id IS DISTINCT FROM s.id OR o.stage_id IS NULL OR r.original_sha256 IS DISTINCT FROM s.source_sha256 OR
      sp.stage_purchase_rows IS DISTINCT FROM r.purchase_row_count::bigint OR
      sp.stage_purchase_ids IS DISTINCT FROM r.purchase_ids OR
      rp.linked_purchase_rows IS DISTINCT FROM r.purchase_row_count::bigint OR
      coalesce(refp.reference_purchase_rows,0)>r.purchase_row_count OR coalesce(xp.xero_source_rows,0)>r.purchase_row_count OR
      d.import_status IS DISTINCT FROM 'extracted'
    )) AS receipt_integrity_conflict
  FROM documents d
  LEFT JOIN active_stage s ON s.xero_invoice_id=d.xero_invoice_id
  LEFT JOIN public.data_centre_supplier_original_reviews o ON o.stage_id=s.id
  LEFT JOIN public.data_centre_supplier_import_receipts r ON r.xero_invoice_id=d.xero_invoice_id
  LEFT JOIN stage_purchase_counts sp ON sp.supplier_import_stage_id=r.stage_id
  LEFT JOIN register_purchase_counts rp ON rp.supplier_register_id=d.xero_invoice_id
  LEFT JOIN reference_purchase_counts refp ON refp.supplier_key=d.supplier_key AND refp.reference_key=d.reference_key
  LEFT JOIN xero_purchase_counts xp ON xp.source_document_id=d.xero_invoice_id::text
  LEFT JOIN case_counts c ON c.xero_invoice_id=d.xero_invoice_id
)
SELECT e.*,
 CASE
   WHEN receipt_stage_id IS NOT NULL AND (receipt_integrity_conflict OR open_case_count>0 OR possible_duplicate OR needs_reconciliation OR same_reference_records>1 OR current_stage_metadata_conflict OR register_identity_incomplete) THEN 'posted_review'
   WHEN receipt_stage_id IS NOT NULL THEN 'posted'
   WHEN import_status='extracted' OR linked_purchase_rows>0 OR reference_purchase_rows>0 OR xero_source_rows>0 THEN 'legacy_review'
   WHEN open_case_count>0 OR possible_duplicate OR needs_reconciliation OR same_reference_records>1 OR register_identity_incomplete OR current_stage_metadata_conflict OR import_status='review' OR (import_status='excluded' AND current_stage_id IS NOT NULL) THEN 'reconciliation'
   WHEN import_status='excluded' THEN 'excluded'
   WHEN original_reviewed_at IS NOT NULL THEN 'approved'
   WHEN current_stage_id IS NOT NULL THEN 'awaiting_review'
   ELSE 'awaiting_extraction'
 END AS monitor_status
FROM evidence e;
REVOKE ALL ON public.data_centre_supplier_import_monitor FROM PUBLIC,anon,authenticated;
GRANT SELECT ON public.data_centre_supplier_import_monitor TO authenticated;
COMMENT ON VIEW public.data_centre_supplier_import_monitor IS 'One row per register ID. Receipt-backed posting, current revision, unresolved case flags and conservative source completeness indicators. No data writes.';
