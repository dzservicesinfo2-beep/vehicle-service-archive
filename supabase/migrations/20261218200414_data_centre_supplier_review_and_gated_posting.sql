-- Additive supplier-original review and gated posting. Posting stays disabled until rollout testing.
CREATE TABLE data_centre_private.supplier_import_control (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  posting_enabled boolean NOT NULL DEFAULT false
);
ALTER TABLE data_centre_private.supplier_import_control ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON data_centre_private.supplier_import_control FROM PUBLIC, anon, authenticated;
INSERT INTO data_centre_private.supplier_import_control(singleton,posting_enabled) VALUES(true,false);

CREATE TABLE public.data_centre_supplier_original_reviews (
  stage_id uuid PRIMARY KEY REFERENCES public.data_centre_supplier_import_staging(id),
  original_sha256 text NOT NULL CHECK(original_sha256 ~ '^[a-f0-9]{64}$'),
  original_file_name text NOT NULL CHECK(char_length(btrim(original_file_name)) BETWEEN 1 AND 400),
  original_file_bytes bigint NOT NULL CHECK(original_file_bytes BETWEEN 1 AND 40000000),
  reviewed_by uuid NOT NULL,
  reviewed_at timestamptz NOT NULL DEFAULT now(),
  review_checks jsonb NOT NULL CHECK(review_checks='{"invoice_identity":true,"all_lines":true,"vehicle_and_prices":true}'::jsonb),
  evidence_method text NOT NULL DEFAULT 'reviewer_attestation_browser_sha256_v1' CHECK(evidence_method='reviewer_attestation_browser_sha256_v1')
);
ALTER TABLE public.data_centre_supplier_original_reviews ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.data_centre_supplier_original_reviews FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.data_centre_supplier_original_reviews TO authenticated;
CREATE POLICY supplier_original_review_read ON public.data_centre_supplier_original_reviews FOR SELECT TO authenticated
  USING ((SELECT data_centre_private.can_access()));

CREATE TABLE public.data_centre_supplier_import_receipts (
  stage_id uuid PRIMARY KEY REFERENCES public.data_centre_supplier_original_reviews(stage_id),
  xero_invoice_id uuid NOT NULL UNIQUE REFERENCES public.data_centre_supplier_documents(xero_invoice_id),
  original_sha256 text NOT NULL CHECK(original_sha256 ~ '^[a-f0-9]{64}$'),
  posted_by uuid NOT NULL,
  posted_at timestamptz NOT NULL DEFAULT now(),
  purchase_row_count integer NOT NULL CHECK(purchase_row_count BETWEEN 1 AND 300),
  purchase_ids uuid[] NOT NULL CHECK(cardinality(purchase_ids)=purchase_row_count)
);
ALTER TABLE public.data_centre_supplier_import_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.data_centre_supplier_import_receipts FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.data_centre_supplier_import_receipts TO authenticated;
CREATE POLICY supplier_import_receipt_read ON public.data_centre_supplier_import_receipts FOR SELECT TO authenticated
  USING ((SELECT data_centre_private.can_access()));

ALTER TABLE public.data_centre_part_purchases
  ADD COLUMN supplier_import_stage_id uuid REFERENCES public.data_centre_supplier_import_staging(id),
  ADD COLUMN supplier_register_id uuid REFERENCES public.data_centre_supplier_documents(xero_invoice_id),
  ADD COLUMN supplier_part_number text,
  ADD CONSTRAINT supplier_import_provenance_check CHECK(
    (supplier_import_stage_id IS NULL AND supplier_register_id IS NULL)
    OR (supplier_import_stage_id IS NOT NULL AND supplier_register_id IS NOT NULL AND left(source_key,21)='supplier-original-v1:')
  );
CREATE INDEX part_purchase_supplier_stage_idx ON public.data_centre_part_purchases(supplier_import_stage_id) WHERE supplier_import_stage_id IS NOT NULL;
CREATE INDEX part_purchase_supplier_register_idx ON public.data_centre_part_purchases(supplier_register_id) WHERE supplier_register_id IS NOT NULL;
-- The existing manual/legacy purchase pathway stays unchanged. Reserve auto-import provenance for the finalizer.
CREATE FUNCTION data_centre_private.guard_supplier_import_provenance()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=''
AS $$
BEGIN
  IF current_user IN ('anon','authenticated') THEN
    IF TG_OP='UPDATE' THEN
      IF OLD.supplier_import_stage_id IS NOT NULL OR left(OLD.source_key,21)='supplier-original-v1:' THEN
        RAISE EXCEPTION 'Imported purchase rows must be reconciled through the controlled process' USING ERRCODE='42501';
      END IF;
    END IF;
    IF NEW.supplier_import_stage_id IS NOT NULL OR NEW.supplier_register_id IS NOT NULL OR left(NEW.source_key,21)='supplier-original-v1:' THEN
      RAISE EXCEPTION 'Auto-import provenance is reserved for controlled invoice posting' USING ERRCODE='42501';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER supplier_import_provenance_guard BEFORE INSERT OR UPDATE ON public.data_centre_part_purchases
 FOR EACH ROW EXECUTE FUNCTION data_centre_private.guard_supplier_import_provenance();

CREATE FUNCTION data_centre_private.supplier_import_posting_status()
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=''
AS $$
BEGIN
  IF auth.uid() IS NULL OR NOT coalesce(data_centre_private.can_access(),false) THEN RAISE EXCEPTION 'Data Centre access required' USING ERRCODE='42501'; END IF;
  RETURN coalesce((SELECT posting_enabled FROM data_centre_private.supplier_import_control WHERE singleton),false);
END $$;
CREATE FUNCTION public.data_centre_supplier_import_posting_status()
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path=''
AS $$ SELECT data_centre_private.supplier_import_posting_status() $$;

CREATE FUNCTION data_centre_private.review_supplier_original(p_stage_id uuid,p_source_sha256 text,p_file_name text,p_file_bytes bigint,p_checks jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $$
DECLARE s public.data_centre_supplier_import_staging%ROWTYPE; prior public.data_centre_supplier_original_reviews%ROWTYPE; checked jsonb; actor uuid:=auth.uid();
BEGIN
  IF actor IS NULL OR NOT coalesce(data_centre_private.can_access(),false) THEN RAISE EXCEPTION 'Data Centre access required' USING ERRCODE='42501'; END IF;
  IF p_checks IS DISTINCT FROM '{"invoice_identity":true,"all_lines":true,"vehicle_and_prices":true}'::jsonb OR
     coalesce(char_length(btrim(p_file_name)),0) NOT BETWEEN 1 AND 400 OR p_file_bytes IS NULL OR p_file_bytes NOT BETWEEN 1 AND 40000000 OR
     coalesce(p_source_sha256,'') !~ '^[a-f0-9]{64}$' THEN
    RETURN jsonb_build_object('status','review','message','A complete original-review attestation and valid local file evidence are required.');
  END IF;
  SELECT * INTO s FROM public.data_centre_supplier_import_staging WHERE id=p_stage_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('status','review','message','Staged invoice was not found.'); END IF;
  IF s.source_sha256 IS DISTINCT FROM p_source_sha256 THEN RETURN jsonb_build_object('status','review','message','The selected file fingerprint differs from the staged original.'); END IF;
  SELECT * INTO prior FROM public.data_centre_supplier_original_reviews WHERE stage_id=s.id;
  IF FOUND THEN RETURN jsonb_build_object('status','already_approved','stage_id',s.id,'reviewed_at',prior.reviewed_at,'purchase_rows_written',0); END IF;
  checked:=data_centre_private.assess_supplier_import_invoice(s.invoice_payload);
  IF checked->>'status' IS DISTINCT FROM 'ready_for_original_review' OR checked IS DISTINCT FROM s.server_assessment THEN
    RETURN jsonb_build_object('status','review','message','Register or assessment has changed. Reconcile before approval.','issues',checked->'issues');
  END IF;
  INSERT INTO public.data_centre_supplier_original_reviews(stage_id,original_sha256,original_file_name,original_file_bytes,reviewed_by,review_checks)
    VALUES(s.id,p_source_sha256,btrim(p_file_name),p_file_bytes,actor,p_checks)
    RETURNING * INTO prior;
  RETURN jsonb_build_object('status','approved','stage_id',s.id,'reviewed_at',prior.reviewed_at,'purchase_rows_written',0);
END $$;
CREATE FUNCTION public.data_centre_review_supplier_original(p_stage_id uuid,p_source_sha256 text,p_file_name text,p_file_bytes bigint,p_checks jsonb)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path=''
AS $$ SELECT data_centre_private.review_supplier_original(p_stage_id,p_source_sha256,p_file_name,p_file_bytes,p_checks) $$;

CREATE FUNCTION data_centre_private.finalize_supplier_invoice(p_stage_id uuid,p_confirm boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $$
DECLARE actor uuid:=auth.uid(); enabled boolean; s public.data_centre_supplier_import_staging%ROWTYPE;
  original public.data_centre_supplier_original_reviews%ROWTYPE; receipt public.data_centre_supplier_import_receipts%ROWTYPE;
  checked jsonb; inserted uuid[]; expected_count integer; updated_count integer;
BEGIN
  IF actor IS NULL OR NOT coalesce(data_centre_private.can_access(),false) THEN RAISE EXCEPTION 'Data Centre access required' USING ERRCODE='42501'; END IF;
  IF p_confirm IS DISTINCT FROM true THEN RETURN jsonb_build_object('status','review','message','Explicit posting confirmation is required.','purchase_rows_written',0); END IF;
  SELECT posting_enabled INTO enabled FROM data_centre_private.supplier_import_control WHERE singleton FOR SHARE;
  IF enabled IS DISTINCT FROM true THEN RETURN jsonb_build_object('status','locked','message','Final posting is locked pending rollout testing.','purchase_rows_written',0); END IF;
  -- Serialize register and purchase changes while revalidating and posting one invoice. A timeout rolls back safely.
  PERFORM set_config('lock_timeout','3000',true);
  LOCK TABLE public.data_centre_supplier_documents IN SHARE ROW EXCLUSIVE MODE;
  LOCK TABLE public.data_centre_part_purchases IN SHARE ROW EXCLUSIVE MODE;
  SELECT * INTO s FROM public.data_centre_supplier_import_staging WHERE id=p_stage_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('status','review','message','Staged invoice was not found.','purchase_rows_written',0); END IF;
  SELECT * INTO receipt FROM public.data_centre_supplier_import_receipts WHERE stage_id=s.id;
  IF FOUND THEN
    RETURN jsonb_build_object('status','already_imported','stage_id',s.id,'purchase_row_count',receipt.purchase_row_count,'purchase_rows_written',0);
  END IF;
  SELECT * INTO original FROM public.data_centre_supplier_original_reviews WHERE stage_id=s.id;
  IF NOT FOUND OR original.original_sha256 IS DISTINCT FROM s.source_sha256 THEN
    RETURN jsonb_build_object('status','review','message','Matching original-file review is required.','purchase_rows_written',0);
  END IF;
  checked:=data_centre_private.assess_supplier_import_invoice(s.invoice_payload);
  IF checked->>'status' IS DISTINCT FROM 'ready_for_original_review' OR checked IS DISTINCT FROM s.server_assessment OR
     checked->>'xero_invoice_id' IS DISTINCT FROM s.xero_invoice_id::text THEN
    RETURN jsonb_build_object('status','review','message','Validation changed after staging. Reconcile before posting.','issues',checked->'issues','purchase_rows_written',0);
  END IF;
  expected_count:=jsonb_array_length(checked->'proposed_rows');
  IF expected_count NOT BETWEEN 1 AND 300 OR expected_count IS DISTINCT FROM (checked->>'part_lines')::integer THEN
    RAISE EXCEPTION 'Invalid proposed row count';
  END IF;
  WITH posted AS (
    INSERT INTO public.data_centre_part_purchases(
      source_key,invoice_number,purchase_date,registration,make,model,vehicle_year,part_name,original_description,supplier,quantity,
      unit_cost_inc_vat,recommended_retail,retail_vat_included,currency,source_system,source_document_id,source_line_ref,
      vehicle_year_basis,vehicle_match_status,unit_cost_ex_vat,invoice_vat_rate,document_kind,supplier_part_number,supplier_import_stage_id,supplier_register_id
    )
    SELECT r.source_key,r.invoice_number,r.purchase_date,r.registration,r.make,r.model,r.vehicle_year,r.part_name,r.original_description,r.supplier,r.quantity,
      r.unit_cost_inc_vat,r.recommended_retail,r.retail_vat_included,r.currency,r.source_system,r.source_document_id,r.source_line_ref,
      r.vehicle_year_basis,r.vehicle_match_status,r.unit_cost_ex_vat,r.invoice_vat_rate,r.document_kind,r.supplier_part_number,s.id,s.xero_invoice_id
    FROM jsonb_to_recordset(checked->'proposed_rows') AS r(
      source_key text,invoice_number text,purchase_date date,registration text,make text,model text,vehicle_year integer,part_name text,original_description text,
      supplier text,quantity numeric,unit_cost_inc_vat numeric,recommended_retail numeric,retail_vat_included boolean,currency text,source_system text,
      source_document_id text,source_line_ref text,vehicle_year_basis text,vehicle_match_status text,unit_cost_ex_vat numeric,invoice_vat_rate numeric,
      document_kind text,supplier_part_number text
    ) RETURNING id
  ) SELECT array_agg(id ORDER BY id) INTO inserted FROM posted;
  IF cardinality(inserted) IS DISTINCT FROM expected_count THEN RAISE EXCEPTION 'Unexpected number of posted part rows'; END IF;
  UPDATE public.data_centre_supplier_documents SET import_status='extracted',original_reference=coalesce(original_reference,s.invoice_payload->>'source_file_name')
    WHERE xero_invoice_id=s.xero_invoice_id AND import_status IN ('awaiting_original','review') AND NOT possible_duplicate AND NOT needs_reconciliation;
  GET DIAGNOSTICS updated_count=ROW_COUNT;
  IF updated_count<>1 THEN RAISE EXCEPTION 'Supplier register changed during posting'; END IF;
  INSERT INTO public.data_centre_supplier_import_receipts(stage_id,xero_invoice_id,original_sha256,posted_by,purchase_row_count,purchase_ids)
    VALUES(s.id,s.xero_invoice_id,s.source_sha256,actor,expected_count,inserted);
  RETURN jsonb_build_object('status','imported','stage_id',s.id,'purchase_row_count',expected_count,'purchase_rows_written',expected_count);
END $$;
CREATE FUNCTION public.data_centre_finalize_supplier_invoice(p_stage_id uuid,p_confirm boolean)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path=''
AS $$ SELECT data_centre_private.finalize_supplier_invoice(p_stage_id,p_confirm) $$;

REVOKE ALL ON FUNCTION data_centre_private.guard_supplier_import_provenance(),data_centre_private.supplier_import_posting_status(),
 data_centre_private.review_supplier_original(uuid,text,text,bigint,jsonb),data_centre_private.finalize_supplier_invoice(uuid,boolean),
 public.data_centre_supplier_import_posting_status(),public.data_centre_review_supplier_original(uuid,text,text,bigint,jsonb),
 public.data_centre_finalize_supplier_invoice(uuid,boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION data_centre_private.supplier_import_posting_status(),data_centre_private.review_supplier_original(uuid,text,text,bigint,jsonb),
 data_centre_private.finalize_supplier_invoice(uuid,boolean),public.data_centre_supplier_import_posting_status(),
 public.data_centre_review_supplier_original(uuid,text,text,bigint,jsonb),public.data_centre_finalize_supplier_invoice(uuid,boolean) TO authenticated;
COMMENT ON TABLE public.data_centre_supplier_original_reviews IS 'Immutable reviewer attestation with browser-computed matching hash, not server-side original document verification.';
COMMENT ON TABLE public.data_centre_supplier_import_receipts IS 'Atomic posting receipts. New purchase rows and register status must be committed together.';
COMMENT ON TABLE data_centre_private.supplier_import_control IS 'Posting disabled for pre-release; privileged rollout change required after testing.';
