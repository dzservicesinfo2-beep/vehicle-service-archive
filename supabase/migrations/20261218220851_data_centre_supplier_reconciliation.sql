-- Additive reconciliation hold and immutable case history; no existing supplier or purchase rows are modified.
CREATE TABLE public.data_centre_supplier_reconciliation_cases (
  id uuid PRIMARY KEY,
  xero_invoice_id uuid NOT NULL REFERENCES public.data_centre_supplier_documents(xero_invoice_id),
  stage_id uuid REFERENCES public.data_centre_supplier_import_staging(id),
  category text NOT NULL CHECK(category IN ('invoice_identity','original_missing','duplicate','extraction','vehicle','price_or_vat','credit_or_overhead','posted_correction','other')),
  details text NOT NULL CHECK(char_length(btrim(details)) BETWEEN 10 AND 2000),
  evidence_reference text CHECK(evidence_reference IS NULL OR char_length(btrim(evidence_reference)) BETWEEN 1 AND 400),
  opened_by uuid NOT NULL,
  opened_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX supplier_reconciliation_document_idx ON public.data_centre_supplier_reconciliation_cases(xero_invoice_id,opened_at DESC);
CREATE INDEX supplier_reconciliation_stage_idx ON public.data_centre_supplier_reconciliation_cases(stage_id) WHERE stage_id IS NOT NULL;
ALTER TABLE public.data_centre_supplier_reconciliation_cases ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.data_centre_supplier_reconciliation_cases FROM PUBLIC,anon,authenticated;
GRANT SELECT ON public.data_centre_supplier_reconciliation_cases TO authenticated;
CREATE POLICY supplier_reconciliation_cases_read ON public.data_centre_supplier_reconciliation_cases FOR SELECT TO authenticated
 USING ((SELECT data_centre_private.can_access()));

CREATE TABLE public.data_centre_supplier_reconciliation_resolutions (
  case_id uuid PRIMARY KEY REFERENCES public.data_centre_supplier_reconciliation_cases(id),
  basis text NOT NULL CHECK(basis IN ('verified_no_change','source_reconciled')),
  details text NOT NULL CHECK(char_length(btrim(details)) BETWEEN 10 AND 2000),
  evidence_reference text NOT NULL CHECK(char_length(btrim(evidence_reference)) BETWEEN 1 AND 400),
  resolved_by uuid NOT NULL,
  resolved_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.data_centre_supplier_reconciliation_resolutions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.data_centre_supplier_reconciliation_resolutions FROM PUBLIC,anon,authenticated;
GRANT SELECT ON public.data_centre_supplier_reconciliation_resolutions TO authenticated;
CREATE POLICY supplier_reconciliation_resolutions_read ON public.data_centre_supplier_reconciliation_resolutions FOR SELECT TO authenticated
 USING ((SELECT data_centre_private.can_access()));

CREATE VIEW public.data_centre_supplier_reconciliation_queue WITH(security_invoker=true) AS
 SELECT c.id,c.xero_invoice_id,c.stage_id,c.category,c.details,c.evidence_reference,c.opened_by,c.opened_at,
 d.supplier,d.invoice_number,d.invoice_date,d.currency,d.invoice_total,d.possible_duplicate,d.needs_reconciliation,d.import_status,
 CASE WHEN r.case_id IS NULL THEN 'open' ELSE 'resolved' END AS status,
 r.basis AS resolution_basis,r.details AS resolution_details,r.evidence_reference AS resolution_reference,r.resolved_at,r.resolved_by
 FROM public.data_centre_supplier_reconciliation_cases c
 JOIN public.data_centre_supplier_documents d ON d.xero_invoice_id=c.xero_invoice_id
 LEFT JOIN public.data_centre_supplier_reconciliation_resolutions r ON r.case_id=c.id;
REVOKE ALL ON public.data_centre_supplier_reconciliation_queue FROM PUBLIC,anon,authenticated;
GRANT SELECT ON public.data_centre_supplier_reconciliation_queue TO authenticated;

CREATE FUNCTION data_centre_private.supplier_reconciliation_open(p_xero_invoice_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path=''
AS $$ SELECT EXISTS(
 SELECT 1 FROM public.data_centre_supplier_reconciliation_cases c
 WHERE c.xero_invoice_id=p_xero_invoice_id
 AND NOT EXISTS(SELECT 1 FROM public.data_centre_supplier_reconciliation_resolutions r WHERE r.case_id=c.id)
) $$;

CREATE FUNCTION data_centre_private.open_supplier_reconciliation(p_case_id uuid,p_xero_invoice_id uuid,p_stage_id uuid,p_category text,p_details text,p_evidence_reference text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $$
DECLARE actor uuid:=auth.uid(); existing public.data_centre_supplier_reconciliation_cases%ROWTYPE; ref text:=nullif(btrim(p_evidence_reference),'');
BEGIN
  IF actor IS NULL OR NOT coalesce(data_centre_private.can_access(),false) THEN RAISE EXCEPTION 'Data Centre access required' USING ERRCODE='42501'; END IF;
  IF p_case_id IS NULL OR p_xero_invoice_id IS NULL OR p_category IS NULL OR p_category NOT IN ('invoice_identity','original_missing','duplicate','extraction','vehicle','price_or_vat','credit_or_overhead','posted_correction','other') OR
     coalesce(char_length(btrim(p_details)),0) NOT BETWEEN 10 AND 2000 OR coalesce(char_length(ref),0)>400 THEN
    RETURN jsonb_build_object('status','review','message','Choose an invoice and issue type, and explain the discrepancy.');
  END IF;
  -- Same ordering/lock mode as final posting: a case cannot take effect halfway through a posting.
  PERFORM set_config('lock_timeout','3000',true);
  LOCK TABLE public.data_centre_supplier_documents IN SHARE ROW EXCLUSIVE MODE;
  SELECT * INTO existing FROM public.data_centre_supplier_reconciliation_cases WHERE id=p_case_id;
  IF FOUND THEN
    IF existing.xero_invoice_id=p_xero_invoice_id AND existing.stage_id IS NOT DISTINCT FROM p_stage_id AND existing.category=p_category AND existing.details=btrim(p_details) AND existing.evidence_reference IS NOT DISTINCT FROM ref THEN
      RETURN jsonb_build_object('status','already_recorded','case_id',existing.id);
    END IF;
    RETURN jsonb_build_object('status','conflict','message','This request already has different recorded values. No record was replaced.');
  END IF;
  IF NOT EXISTS(SELECT 1 FROM public.data_centre_supplier_documents d WHERE d.xero_invoice_id=p_xero_invoice_id) THEN
    RETURN jsonb_build_object('status','review','message','Supplier register record not found.');
  END IF;
  IF p_stage_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.data_centre_supplier_import_staging s WHERE s.id=p_stage_id AND s.xero_invoice_id=p_xero_invoice_id) THEN
    RETURN jsonb_build_object('status','review','message','The staged extraction does not belong to this supplier register record.');
  END IF;
  -- Repeated equivalent open issue: preserve the first record rather than multiply holds.
  SELECT c.* INTO existing FROM public.data_centre_supplier_reconciliation_cases c
  WHERE c.xero_invoice_id=p_xero_invoice_id AND c.stage_id IS NOT DISTINCT FROM p_stage_id AND c.category=p_category AND c.details=btrim(p_details) AND c.evidence_reference IS NOT DISTINCT FROM ref
  AND NOT EXISTS(SELECT 1 FROM public.data_centre_supplier_reconciliation_resolutions r WHERE r.case_id=c.id)
  ORDER BY c.opened_at,c.id LIMIT 1;
  IF FOUND THEN RETURN jsonb_build_object('status','already_recorded','case_id',existing.id); END IF;
  INSERT INTO public.data_centre_supplier_reconciliation_cases(id,xero_invoice_id,stage_id,category,details,evidence_reference,opened_by)
  VALUES(p_case_id,p_xero_invoice_id,p_stage_id,p_category,btrim(p_details),ref,actor);
  RETURN jsonb_build_object('status','opened','case_id',p_case_id);
END $$;

CREATE FUNCTION data_centre_private.resolve_supplier_reconciliation(p_case_id uuid,p_basis text,p_details text,p_evidence_reference text,p_confirm boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $$
DECLARE actor uuid:=auth.uid(); c public.data_centre_supplier_reconciliation_cases%ROWTYPE; prior public.data_centre_supplier_reconciliation_resolutions%ROWTYPE; ref text:=nullif(btrim(p_evidence_reference),'');
BEGIN
  IF actor IS NULL OR NOT coalesce(data_centre_private.can_access(),false) THEN RAISE EXCEPTION 'Data Centre access required' USING ERRCODE='42501'; END IF;
  IF p_case_id IS NULL OR p_confirm IS DISTINCT FROM true OR p_basis IS NULL OR p_basis NOT IN ('verified_no_change','source_reconciled') OR
    coalesce(char_length(btrim(p_details)),0) NOT BETWEEN 10 AND 2000 OR coalesce(char_length(ref),0) NOT BETWEEN 1 AND 400 THEN
    RETURN jsonb_build_object('status','review','message','Resolution evidence and explicit confirmation are required.');
  END IF;
  PERFORM set_config('lock_timeout','3000',true);
  LOCK TABLE public.data_centre_supplier_documents IN SHARE ROW EXCLUSIVE MODE;
  SELECT * INTO c FROM public.data_centre_supplier_reconciliation_cases WHERE id=p_case_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('status','review','message','Reconciliation case not found.'); END IF;
  SELECT * INTO prior FROM public.data_centre_supplier_reconciliation_resolutions WHERE case_id=c.id;
  IF FOUND THEN
    IF prior.basis=p_basis AND prior.details=btrim(p_details) AND prior.evidence_reference=ref THEN
      RETURN jsonb_build_object('status','already_resolved','case_id',c.id);
    END IF;
    RETURN jsonb_build_object('status','conflict','message','This case already has a different resolution. No record was replaced.');
  END IF;
  -- The resolution clears only this case hold; the register, source, approval and prices remain unchanged.
  INSERT INTO public.data_centre_supplier_reconciliation_resolutions(case_id,basis,details,evidence_reference,resolved_by)
  VALUES(c.id,p_basis,btrim(p_details),ref,actor);
  RETURN jsonb_build_object('status','resolved','case_id',c.id);
END $$;

CREATE FUNCTION public.data_centre_open_supplier_reconciliation(p_case_id uuid,p_xero_invoice_id uuid,p_stage_id uuid,p_category text,p_details text,p_evidence_reference text)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path=''
AS $$ SELECT data_centre_private.open_supplier_reconciliation(p_case_id,p_xero_invoice_id,p_stage_id,p_category,p_details,p_evidence_reference) $$;
CREATE FUNCTION public.data_centre_resolve_supplier_reconciliation(p_case_id uuid,p_basis text,p_details text,p_evidence_reference text,p_confirm boolean)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path=''
AS $$ SELECT data_centre_private.resolve_supplier_reconciliation(p_case_id,p_basis,p_details,p_evidence_reference,p_confirm) $$;

REVOKE ALL ON FUNCTION data_centre_private.supplier_reconciliation_open(uuid),
 data_centre_private.open_supplier_reconciliation(uuid,uuid,uuid,text,text,text),
 data_centre_private.resolve_supplier_reconciliation(uuid,text,text,text,boolean),
 public.data_centre_open_supplier_reconciliation(uuid,uuid,uuid,text,text,text),
 public.data_centre_resolve_supplier_reconciliation(uuid,text,text,text,boolean) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION data_centre_private.supplier_reconciliation_open(uuid),
 data_centre_private.open_supplier_reconciliation(uuid,uuid,uuid,text,text,text),
 data_centre_private.resolve_supplier_reconciliation(uuid,text,text,text,boolean),
 public.data_centre_open_supplier_reconciliation(uuid,uuid,uuid,text,text,text),
 public.data_centre_resolve_supplier_reconciliation(uuid,text,text,text,boolean) TO authenticated;
COMMENT ON TABLE public.data_centre_supplier_reconciliation_cases IS 'Append-only discrepancy reports. Open cases hold automated staging, approval and posting; no edits to historical financial records.';
COMMENT ON TABLE public.data_centre_supplier_reconciliation_resolutions IS 'Immutable evidence-based hold clearance. Does not override source flags or alter an extraction, approval, or financial row.';

CREATE OR REPLACE FUNCTION data_centre_private.assess_supplier_import_invoice(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $$
DECLARE
  issues jsonb:='[]'; proposed jsonb:='[]'; refs text[]:=ARRAY[]::text[]; signatures text[]:=ARRAY[]::text[]; signature text;
  line jsonb; ref text; kind text; idx integer:=0; part_count integer:=0; other_count integer:=0;
  v_supplier text; invoice_no text; src text; src_id text; fingerprint text; curr text; invoice_d date;
  ledger public.data_centre_supplier_documents%ROWTYPE; matches integer:=0; existing integer:=0;
  invoice_net numeric; invoice_vat numeric; invoice_gross numeric; q numeric; unit_net numeric;
  line_net numeric; line_vat numeric; line_gross numeric; rate numeric; discount numeric; unit_gross numeric; rrp numeric;
  sum_net numeric:=0; sum_vat numeric:=0; sum_gross numeric:=0; sums_valid boolean:=true;
  reg text; make text; model text; yr integer; basis text; line_valid boolean;
BEGIN
  IF p IS NULL OR jsonb_typeof(p)<>'object' OR octet_length(p::text)>260000 THEN
    RETURN jsonb_build_object('status','review','issues',data_centre_private.supplier_import_issue('invalid_payload','Invoice must be a structured object of at most 260 KB.'),'proposed_rows','[]'::jsonb,'part_lines',0,'non_part_lines',0);
  END IF;
  v_supplier:=btrim(coalesce(p->>'supplier','')); invoice_no:=btrim(coalesce(p->>'invoice_number',''));
  src:=coalesce(p->>'source_system',''); src_id:=btrim(coalesce(p->>'source_document_id',''));
  fingerprint:=lower(coalesce(p->>'source_sha256','')); curr:=coalesce(p->>'currency','');
  IF v_supplier='' OR char_length(v_supplier)>250 OR invoice_no='' OR char_length(invoice_no)>180 OR
     jsonb_typeof(p->'supplier') IS DISTINCT FROM 'string' OR jsonb_typeof(p->'invoice_number') IS DISTINCT FROM 'string' THEN
    issues:=issues||data_centre_private.supplier_import_issue('invoice_identity','Explicit supplier and invoice number are required.');
  END IF;
  IF src NOT IN ('hubdoc','xero','manual_original') OR src_id='' OR char_length(src_id)>250 OR
     coalesce(char_length(btrim(p->>'source_file_name')),0) NOT BETWEEN 1 AND 400 OR fingerprint !~ '^[a-f0-9]{64}$' THEN
    issues:=issues||data_centre_private.supplier_import_issue('source_evidence','Original file reference, source system and SHA-256 are required.');
  END IF;
  IF curr !~ '^[A-Z]{3}$' THEN issues:=issues||data_centre_private.supplier_import_issue('currency','An explicit currency code is required.'); END IF;
  IF coalesce(p->>'document_kind','')<>'invoice' THEN issues:=issues||data_centre_private.supplier_import_issue('document_kind','Credit notes and other document types require separate handling.'); END IF;
  BEGIN
    IF coalesce(p->>'invoice_date','') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN
      invoice_d:=(p->>'invoice_date')::date;
      IF to_char(invoice_d,'YYYY-MM-DD')<>p->>'invoice_date' THEN invoice_d:=NULL; END IF;
    END IF;
  EXCEPTION WHEN datetime_field_overflow OR invalid_datetime_format THEN invoice_d:=NULL;
  END;
  IF invoice_d IS NULL THEN issues:=issues||data_centre_private.supplier_import_issue('invoice_date','Printed invoice date is missing or invalid.'); END IF;
  invoice_net:=data_centre_private.supplier_import_decimal(p->>'invoice_total_ex_vat',2);
  invoice_vat:=data_centre_private.supplier_import_decimal(p->>'invoice_total_vat',2);
  invoice_gross:=data_centre_private.supplier_import_decimal(p->>'invoice_total_inc_vat',2);
  IF invoice_net IS NULL OR invoice_vat IS NULL OR invoice_gross IS NULL OR least(invoice_net,invoice_vat,invoice_gross)<0 OR invoice_net+invoice_vat<>invoice_gross THEN
    issues:=issues||data_centre_private.supplier_import_issue('invoice_totals','Printed positive invoice net, VAT and gross totals must reconcile exactly.');
  END IF;

  IF v_supplier<>'' AND invoice_no<>'' THEN
    SELECT count(*) INTO matches FROM public.data_centre_supplier_documents d
      WHERE data_centre_private.supplier_import_norm(d.supplier)=data_centre_private.supplier_import_norm(v_supplier)
      AND data_centre_private.supplier_import_norm(d.invoice_number)=data_centre_private.supplier_import_norm(invoice_no);
    IF matches<>1 THEN
      issues:=issues||data_centre_private.supplier_import_issue('register_reference','Supplier and invoice number must match exactly one register record.');
    ELSE
      SELECT * INTO ledger FROM public.data_centre_supplier_documents d
        WHERE data_centre_private.supplier_import_norm(d.supplier)=data_centre_private.supplier_import_norm(v_supplier)
        AND data_centre_private.supplier_import_norm(d.invoice_number)=data_centre_private.supplier_import_norm(invoice_no);
      IF ledger.possible_duplicate OR ledger.needs_reconciliation OR ledger.import_status NOT IN ('awaiting_original','review') THEN
        issues:=issues||data_centre_private.supplier_import_issue('register_review','Register record is flagged, previously processed, or requires reconciliation.');
      END IF;
      IF data_centre_private.supplier_reconciliation_open(ledger.xero_invoice_id) THEN
        issues:=issues||data_centre_private.supplier_import_issue('reconciliation_hold','This invoice has an open reconciliation case. Resolve the discrepancy before staging or posting.');
      END IF;
      IF ledger.invoice_date IS DISTINCT FROM invoice_d OR ledger.currency IS DISTINCT FROM curr OR ledger.invoice_total IS DISTINCT FROM invoice_gross
         OR (src='xero' AND lower(src_id)<>ledger.xero_invoice_id::text) THEN
        issues:=issues||data_centre_private.supplier_import_issue('register_conflict','Date, currency, gross total or explicit Xero source ID conflicts with the register.');
      END IF;
    END IF;
  END IF;
  SELECT count(*) INTO existing FROM public.data_centre_part_purchases pp
    WHERE (v_supplier<>'' AND invoice_no<>'' AND data_centre_private.supplier_import_norm(pp.supplier)=data_centre_private.supplier_import_norm(v_supplier)
      AND data_centre_private.supplier_import_norm(pp.invoice_number)=data_centre_private.supplier_import_norm(invoice_no))
      OR (src_id<>'' AND pp.source_system=src AND pp.source_document_id=src_id)
      OR (fingerprint ~ '^[a-f0-9]{64}$' AND left(pp.source_key, length('supplier-original-v1:'||fingerprint||':'))='supplier-original-v1:'||fingerprint||':');
  IF existing>0 THEN issues:=issues||data_centre_private.supplier_import_issue('existing_purchase','An existing purchase reference must be reconciled before staging again.'); END IF;

  IF jsonb_typeof(p->'lines') IS DISTINCT FROM 'array' THEN
    issues:=issues||data_centre_private.supplier_import_issue('lines','A structured invoice line array is required.');
  ELSIF jsonb_array_length(p->'lines') NOT BETWEEN 1 AND 300 THEN
    issues:=issues||data_centre_private.supplier_import_issue('lines','Use 1–300 lines including all charges and discounts.');
  ELSE
    FOR line IN SELECT value FROM jsonb_array_elements(p->'lines') LOOP
      idx:=idx+1; ref:=btrim(coalesce(line->>'line_ref','')); line_valid:=true;
      IF jsonb_typeof(line) IS DISTINCT FROM 'object' THEN
        issues:=issues||data_centre_private.supplier_import_issue('invalid_line','Each extracted line must be an object.','#'||idx); sums_valid:=false; CONTINUE;
      END IF;
      IF ref='' OR char_length(ref)>180 OR ref=ANY(refs) OR jsonb_typeof(line->'line_ref') IS DISTINCT FROM 'string' THEN
        issues:=issues||data_centre_private.supplier_import_issue('line_reference','Missing, oversized or repeated original line reference.',coalesce(nullif(ref,''),'#'||idx)); line_valid:=false;
      END IF;
      refs:=array_append(refs,ref); ref:=coalesce(nullif(ref,''),'#'||idx);
      kind:=coalesce(line->>'line_type','');
      IF kind NOT IN ('part','surcharge','delivery','labour','overhead','discount','other') OR
         coalesce(char_length(btrim(line->>'description')),0) NOT BETWEEN 1 AND 1000 OR jsonb_typeof(line->'description') IS DISTINCT FROM 'string' THEN
        issues:=issues||data_centre_private.supplier_import_issue('line_identity','Explicit line type and original description are required.',ref); line_valid:=false;
      END IF;
      IF kind='other' THEN issues:=issues||data_centre_private.supplier_import_issue('unclassified_line','Unclassified lines require review.',ref); END IF;
      IF kind='part' THEN part_count:=part_count+1; ELSE other_count:=other_count+1; END IF;
      q:=data_centre_private.supplier_import_decimal(line->>'quantity',4);
      unit_net:=data_centre_private.supplier_import_decimal(line->>'unit_ex_vat',4);
      rate:=data_centre_private.supplier_import_decimal(line->>'vat_rate',4);
      line_net:=data_centre_private.supplier_import_decimal(line->>'line_ex_vat',2);
      line_vat:=data_centre_private.supplier_import_decimal(line->>'line_vat',2);
      line_gross:=data_centre_private.supplier_import_decimal(line->>'line_inc_vat',2);
      discount:=CASE WHEN line->>'line_discount_ex_vat' IS NULL THEN 0 ELSE data_centre_private.supplier_import_decimal(line->>'line_discount_ex_vat',2) END;
      IF q IS NULL OR q<=0 OR q>99999999.9999 OR unit_net IS NULL OR rate IS NULL OR rate<0 OR rate>100 OR
         line_net IS NULL OR line_vat IS NULL OR line_gross IS NULL OR discount IS NULL OR discount<0 THEN
        issues:=issues||data_centre_private.supplier_import_issue('line_values','Line quantity, prices, VAT rate, totals or discount are missing or invalid.',ref); line_valid:=false;
      ELSE
        IF round(q*unit_net,2)-discount<>line_net OR round(line_net*rate/100,2)<>line_vat OR line_net+line_vat<>line_gross THEN
          issues:=issues||data_centre_private.supplier_import_issue('line_reconciliation','Printed line amounts must reconcile exactly; confirm supplier rounding manually.',ref); line_valid:=false;
        END IF;
        IF discount<>0 THEN issues:=issues||data_centre_private.supplier_import_issue('line_discount','Confirm discounted effective cost before staging.',ref); line_valid:=false; END IF;
        IF kind<>'discount' AND least(unit_net,line_net,line_vat,line_gross)<0 THEN
          issues:=issues||data_centre_private.supplier_import_issue('negative_line','Negative non-discount lines require review.',ref); line_valid:=false;
        ELSIF kind='discount' AND line_net>0 THEN
          issues:=issues||data_centre_private.supplier_import_issue('positive_discount','Positive discount line requires review.',ref); line_valid:=false;
        END IF;
      END IF;
      IF line_net IS NULL OR line_vat IS NULL OR line_gross IS NULL THEN sums_valid:=false;
      ELSE sum_net:=sum_net+line_net; sum_vat:=sum_vat+line_vat; sum_gross:=sum_gross+line_gross; END IF;

      IF kind='part' THEN
        reg:=upper(regexp_replace(coalesce(line->>'registration',''),'[^A-Za-z0-9]','','g'));
        make:=btrim(coalesce(line->>'make','')); model:=btrim(coalesce(line->>'model','')); yr:=NULL; basis:='unknown';
        IF char_length(reg) NOT BETWEEN 5 AND 15 OR reg !~ '[A-Z]' OR reg !~ '[0-9]' OR make='' OR model='' OR least(char_length(make),char_length(model))<1
           OR greatest(char_length(make),char_length(model))>250 OR lower(make) IN ('unknown','n/a','not recorded','-') OR lower(model) IN ('unknown','n/a','not recorded','-') OR jsonb_typeof(line->'make') IS DISTINCT FROM 'string' OR jsonb_typeof(line->'model') IS DISTINCT FROM 'string' THEN
          issues:=issues||data_centre_private.supplier_import_issue('vehicle_evidence','Explicit registration, make and model are required; do not infer them.',ref); line_valid:=false;
        END IF;
        IF line->>'vehicle_year' IS NOT NULL THEN
          IF coalesce(line->>'vehicle_year','') ~ '^[0-9]{4}$' THEN
            yr:=(line->>'vehicle_year')::integer;
          END IF;
          IF yr BETWEEN 1886 AND 2200 THEN basis:='invoice';
          ELSE issues:=issues||data_centre_private.supplier_import_issue('vehicle_year','Vehicle year is invalid or unverified.',ref); line_valid:=false; END IF;
        END IF;
        signature:=jsonb_build_array(data_centre_private.supplier_import_norm(line->>'description'),data_centre_private.supplier_import_norm(line->>'part_number'),reg,q,line_net,line_vat,line_gross)::text;
        IF signature=ANY(signatures) THEN issues:=issues||data_centre_private.supplier_import_issue('repeated_part_values','Distinct lines repeat the same extracted part and amounts; check original.',ref); line_valid:=false; END IF;
        signatures:=array_append(signatures,signature);
        rrp:=NULL;
        IF line->>'recommended_retail' IS NOT NULL THEN
          rrp:=data_centre_private.supplier_import_decimal(line->>'recommended_retail',4);
          IF rrp IS NULL OR rrp<0 OR rrp<>round(rrp,2) OR jsonb_typeof(line->'retail_vat_included') IS DISTINCT FROM 'boolean' THEN
            issues:=issues||data_centre_private.supplier_import_issue('retail_evidence','Retail price and VAT basis must fit the purchase schema without rounding.',ref); line_valid:=false;
          END IF;
        END IF;
        IF line_valid THEN
          unit_gross:=round(line_gross/q,2);
          IF unit_net<=0 OR line_net<=0 OR unit_gross<=0 OR unit_gross>9999999999.99 OR unit_net<>round(unit_net,2) OR rate<>round(rate,2)
             OR round(unit_gross*q,2)<>line_gross THEN
            issues:=issues||data_centre_private.supplier_import_issue('unit_precision','Purchase unit cost or rate cannot be represented at database precision without changing a recorded total.',ref); line_valid:=false;
          END IF;
        END IF;
        IF line_valid THEN
          proposed:=proposed||jsonb_build_array(jsonb_build_object('source_key','supplier-original-v1:'||fingerprint||':'||ref,
            'source_system',src,'source_document_id',src_id,'source_line_ref',ref,'invoice_number',invoice_no,'purchase_date',invoice_d,
            'supplier',v_supplier,'currency',curr,'part_name',btrim(line->>'description'),'original_description',line->>'description',
            'supplier_part_number',line->>'part_number','registration',btrim(line->>'registration'),'make',make,'model',model,
            'vehicle_year',yr,'vehicle_year_basis',basis,'vehicle_match_status','invoice_only','quantity',q,'unit_cost_ex_vat',unit_net,
            'unit_cost_inc_vat',unit_gross,'invoice_vat_rate',rate,'recommended_retail',rrp,'retail_vat_included',CASE WHEN rrp IS NULL THEN NULL ELSE (line->>'retail_vat_included')::boolean END,
            'document_kind','invoice','unit_cost_inc_vat_basis','derived from printed line gross divided by quantity'));
        END IF;
      END IF;
    END LOOP;
    IF NOT sums_valid OR invoice_net IS NULL OR invoice_vat IS NULL OR invoice_gross IS NULL OR
       sum_net<>invoice_net OR sum_vat<>invoice_vat OR sum_gross<>invoice_gross THEN
      issues:=issues||data_centre_private.supplier_import_issue('invoice_line_sums','All part and non-part lines must sum exactly to the printed invoice totals.');
    END IF;
  END IF;
  IF part_count=0 THEN issues:=issues||data_centre_private.supplier_import_issue('no_parts','No part lines are eligible for the parts import queue.'); END IF;
  RETURN jsonb_build_object('status',CASE WHEN jsonb_array_length(issues)=0 AND jsonb_array_length(proposed)=part_count AND part_count>0 THEN 'ready_for_original_review' ELSE 'review' END,
    'issues',issues,'xero_invoice_id',ledger.xero_invoice_id,'part_lines',part_count,'non_part_lines',other_count,
    'proposed_rows',CASE WHEN jsonb_array_length(issues)=0 THEN proposed ELSE '[]'::jsonb END,
    'original_verification','not_performed','purchase_rows_written',0);
END $$;
