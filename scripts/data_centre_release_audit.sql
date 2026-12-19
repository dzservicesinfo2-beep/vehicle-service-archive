-- Read-only pre-release audit. Run as the authorised database administrator.
-- Returns aggregate control facts only; never returns customer/vehicle/invoice
-- identifiers, original documents or credentials. Does not change the posting gate.
WITH expected_tables(name) AS (
  VALUES ('data_centre_access'),('data_centre_estimate_drafts'),('data_centre_labour'),
  ('data_centre_labour_reviews'),('data_centre_labour_standards'),('data_centre_part_matches'),
  ('data_centre_part_purchases'),('data_centre_part_sales'),('data_centre_supplier_documents'),
  ('data_centre_supplier_document_revisions'),('data_centre_supplier_import_staging'),
  ('data_centre_supplier_original_reviews'),('data_centre_supplier_import_receipts'),
  ('data_centre_supplier_reconciliation_cases'),('data_centre_supplier_reconciliation_resolutions'),
  ('data_centre_supplier_sync_runs'),('data_centre_supplier_sync_candidates'),
  ('data_centre_supplier_retrieval_attempts')
), tables AS (
  SELECT c.oid,c.relname,c.relrowsecurity
  FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
  WHERE n.nspname='public' AND c.relname LIKE 'data_centre_%' AND c.relkind IN ('r','p')
), expected_views(name) AS (
  VALUES ('data_centre_supplier_import_monitor'),('data_centre_supplier_import_revision_queue'),
         ('data_centre_supplier_reconciliation_queue')
), views AS (
  SELECT c.oid,c.relname,coalesce('security_invoker=true'=ANY(c.reloptions),false) AS invoker
  FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
  WHERE n.nspname='public' AND c.relname LIKE 'data_centre_%' AND c.relkind='v'
), gate AS (
  SELECT count(*) AS rows,coalesce(bool_and(posting_enabled=false),false) AS locked
  FROM data_centre_private.supplier_import_control WHERE singleton
), approval AS (
  SELECT decision,approved_on,task_count,make_count,model_count,excluded_worksheet
  FROM public.data_centre_labour_reviews ORDER BY approved_on DESC,id DESC LIMIT 1
), counts AS (
  SELECT
    (SELECT count(*) FROM public.data_centre_supplier_documents) AS register_rows,
    (SELECT count(*) FROM public.data_centre_supplier_import_monitor) AS monitor_rows,
    (SELECT count(DISTINCT xero_invoice_id) FROM public.data_centre_supplier_import_monitor) AS monitor_distinct,
    (SELECT count(*) FROM public.data_centre_labour) AS labour_rows,
    (SELECT count(*) FROM public.data_centre_part_sales) AS sale_rows,
    (SELECT count(*) FROM public.data_centre_part_purchases) AS purchase_rows,
    (SELECT count(*) FROM public.data_centre_part_matches) AS part_links,
    (SELECT count(*) FROM public.data_centre_labour_standards) AS fixed_standards,
    (SELECT count(*) FROM public.data_centre_supplier_import_staging) AS stage_rows,
    (SELECT count(*) FROM public.data_centre_supplier_original_reviews) AS original_reviews,
    (SELECT count(*) FROM public.data_centre_supplier_import_receipts) AS posting_receipts,
    (SELECT count(*) FROM public.data_centre_supplier_sync_runs) AS sync_runs,
    (SELECT count(*) FROM public.data_centre_supplier_retrieval_attempts) AS retrieval_attempts,
    (SELECT count(*) FROM pg_namespace WHERE nspname LIKE 'dc_sit_%') AS disposable_schemas,
    (SELECT count(*) FROM public.data_centre_access) AS authorised_accounts
), monitor_status AS (
  SELECT monitor_status,count(*) AS records FROM public.data_centre_supplier_import_monitor GROUP BY monitor_status
), pilot AS (
  SELECT count(*) AS eligible_october,
    count(*) FILTER(WHERE has_attachment) AS reported_attachments
  FROM public.data_centre_supplier_import_monitor
  WHERE supplier='Advanced Autoparts' AND invoice_month='2026-10' AND monitor_status='awaiting_extraction'
    AND source_lifecycle_blocked=false AND xero_status IN ('AUTHORISED','PAID')
    AND register_identity_incomplete=false AND possible_duplicate=false AND needs_reconciliation=false
    AND same_reference_records=1 AND open_case_count=0 AND invoice_date IS NOT NULL
    AND nullif(btrim(invoice_number),'') IS NOT NULL
), checks AS (
  SELECT jsonb_build_object(
    'posting_gate_locked',(SELECT rows=1 AND locked FROM gate),
    'expected_tables_present',NOT EXISTS(SELECT 1 FROM expected_tables e WHERE NOT EXISTS(SELECT 1 FROM tables t WHERE t.relname=e.name)),
    'public_tables_rls',coalesce((SELECT bool_and(relrowsecurity) FROM tables),false),
    'anonymous_data_access_denied',NOT EXISTS(
      SELECT 1 FROM tables t WHERE has_table_privilege('anon',t.oid,'SELECT,INSERT,UPDATE,DELETE')
        OR has_any_column_privilege('anon',t.oid,'SELECT,INSERT,UPDATE')
      UNION ALL SELECT 1 FROM views v WHERE has_table_privilege('anon',v.oid,'SELECT')
        OR has_any_column_privilege('anon',v.oid,'SELECT')),
    'expected_views_invoker',NOT EXISTS(SELECT 1 FROM expected_views e WHERE NOT EXISTS(SELECT 1 FROM views v WHERE v.relname=e.name AND invoker))
       AND coalesce((SELECT bool_and(invoker) FROM views),false),
    'anonymous_rpc_denied',NOT EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='public' AND p.proname LIKE 'data_centre_%' AND has_function_privilege('anon',p.oid,'EXECUTE')),
    'controlled_history_direct_writes_denied',NOT EXISTS(SELECT 1 FROM tables t
      WHERE (t.relname LIKE 'data_centre_supplier_%' OR t.relname IN ('data_centre_access','data_centre_labour_reviews','data_centre_labour_standards'))
      AND (has_table_privilege('authenticated',t.oid,'INSERT,UPDATE,DELETE,TRUNCATE')
        OR EXISTS(SELECT 1 FROM pg_attribute a WHERE a.attrelid=t.oid AND a.attnum>0 AND NOT a.attisdropped
          AND (has_column_privilege('authenticated',t.oid,a.attnum,'UPDATE')
            OR (has_column_privilege('authenticated',t.oid,a.attnum,'INSERT')
              AND NOT(t.relname='data_centre_supplier_import_staging' AND a.attname='invoice_payload'))))))
      -- The explicitly allowed staging payload is not a history or financial write.
      AND EXISTS(SELECT 1 FROM tables t JOIN pg_attribute a ON a.attrelid=t.oid
        WHERE t.relname='data_centre_supplier_import_staging' AND a.attname='invoice_payload'
          AND NOT a.attisdropped AND has_column_privilege('authenticated',t.oid,a.attnum,'INSERT'))
      AND EXISTS(SELECT 1 FROM tables t JOIN pg_trigger g ON g.tgrelid=t.oid
        WHERE t.relname='data_centre_supplier_import_staging' AND g.tgname='supplier_import_staging_check'
          AND NOT g.tgisinternal AND g.tgenabled IN ('O','A')),
    'private_gate_client_writes_denied',coalesce((SELECT NOT(
      has_table_privilege('authenticated',c.oid,'INSERT,UPDATE,DELETE') OR has_any_column_privilege('authenticated',c.oid,'INSERT,UPDATE') OR
      has_table_privilege('anon',c.oid,'INSERT,UPDATE,DELETE') OR has_any_column_privilege('anon',c.oid,'INSERT,UPDATE'))
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='data_centre_private' AND c.relname='supplier_import_control'),false),
    'draft_owner_fields_protected',coalesce((SELECT bool_and(
      CASE WHEN a.attname IN ('vehicle','vat_rate','lines') THEN
        has_column_privilege('authenticated',c.oid,a.attnum,'INSERT') AND has_column_privilege('authenticated',c.oid,a.attnum,'UPDATE')
      ELSE NOT has_column_privilege('authenticated',c.oid,a.attnum,'INSERT') AND NOT has_column_privilege('authenticated',c.oid,a.attnum,'UPDATE') END)
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_attribute a ON a.attrelid=c.oid
      WHERE n.nspname='public' AND c.relname='data_centre_estimate_drafts' AND a.attnum>0 AND NOT a.attisdropped),false),
    'authorised_account_count_expected',(SELECT authorised_accounts=2 FROM counts),
    'monitor_register_reconciles',(SELECT register_rows=monitor_rows AND monitor_rows=monitor_distinct FROM counts),
    'approved_historical_checklist_recorded',coalesce((SELECT decision='approved_as_presented' AND task_count>0 FROM approval),false),
    'no_disposable_test_schemas',(SELECT disposable_schemas=0 FROM counts)
  ) AS results
)
SELECT jsonb_build_object(
  'schema_version',1,'scope','dz_services_data_centre','observed_at',
  to_char(statement_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"'),
  'checks',checks.results,'counts',to_jsonb(counts),
  'monitor_statuses',coalesce((SELECT jsonb_object_agg(monitor_status,records) FROM monitor_status),'{}'::jsonb),
  'approval',(SELECT to_jsonb(approval) FROM approval),
  'pilot',jsonb_build_object('supplier','Advanced Autoparts','month','2026-10',
    'eligible_records',pilot.eligible_october,'attachments_reported',pilot.reported_attachments,'proposed_batch_size',5),
  'limitations',jsonb_build_array('Administrative schema and aggregate checks only; does not prove signed-in access or source authenticity.',
    'No original invoice bytes examined; attachment metadata is not verification.','Does not authorise, enable, or execute posting.')
) AS release_audit
FROM checks,counts,pilot;
