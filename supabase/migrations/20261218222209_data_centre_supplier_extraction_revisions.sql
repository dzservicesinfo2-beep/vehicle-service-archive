-- Append-only correction versions for unposted invoice extractions. Existing financial data is unchanged.
ALTER TABLE public.data_centre_supplier_import_staging
 ADD COLUMN revision_no integer NOT NULL DEFAULT 1 CHECK(revision_no BETWEEN 1 AND 1000),
 ADD COLUMN supersedes_stage_id uuid REFERENCES public.data_centre_supplier_import_staging(id),
 ADD COLUMN revision_case_id uuid REFERENCES public.data_centre_supplier_reconciliation_cases(id),
 ADD COLUMN revision_note text,
 ADD COLUMN revision_evidence_reference text,
 ADD CONSTRAINT supplier_import_revision_shape CHECK(
 (revision_no=1 AND supersedes_stage_id IS NULL AND revision_case_id IS NULL AND revision_note IS NULL AND revision_evidence_reference IS NULL)
 OR (revision_no>1 AND supersedes_stage_id IS NOT NULL AND revision_case_id IS NOT NULL
 AND coalesce(char_length(btrim(revision_note)),0) BETWEEN 10 AND 2000
 AND coalesce(char_length(btrim(revision_evidence_reference)),0) BETWEEN 1 AND 400)),
 ADD CONSTRAINT supplier_import_revision_sequence UNIQUE(xero_invoice_id,revision_no),
 ADD CONSTRAINT supplier_import_single_successor UNIQUE(supersedes_stage_id);
-- Retain uniqueness for each root, while permitting a linear history for exactly the same original.
ALTER TABLE public.data_centre_supplier_import_staging
 DROP CONSTRAINT data_centre_supplier_import_staging_source_sha256_key,
 DROP CONSTRAINT data_centre_supplier_import_staging_xero_invoice_id_key;
CREATE UNIQUE INDEX supplier_import_root_fingerprint_idx ON public.data_centre_supplier_import_staging(source_sha256) WHERE supersedes_stage_id IS NULL;
CREATE UNIQUE INDEX supplier_import_root_register_idx ON public.data_centre_supplier_import_staging(xero_invoice_id) WHERE supersedes_stage_id IS NULL;
CREATE INDEX supplier_import_revision_fingerprint_idx ON public.data_centre_supplier_import_staging(source_sha256,revision_no DESC);
CREATE INDEX supplier_import_revision_case_idx ON public.data_centre_supplier_import_staging(revision_case_id) WHERE revision_case_id IS NOT NULL;

CREATE VIEW public.data_centre_supplier_import_revision_queue WITH(security_invoker=true) AS
 SELECT s.*,child.id AS superseded_by_stage_id, (child.id IS NULL) AS is_current
 FROM public.data_centre_supplier_import_staging s
 LEFT JOIN public.data_centre_supplier_import_staging child ON child.supersedes_stage_id=s.id;
REVOKE ALL ON public.data_centre_supplier_import_revision_queue FROM PUBLIC,anon,authenticated;
GRANT SELECT ON public.data_centre_supplier_import_revision_queue TO authenticated;

CREATE FUNCTION data_centre_private.assess_supplier_import_invoice_core(p jsonb,p_check_holds boolean)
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
      IF p_check_holds AND data_centre_private.supplier_reconciliation_open(ledger.xero_invoice_id) THEN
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
REVOKE ALL ON FUNCTION data_centre_private.assess_supplier_import_invoice_core(jsonb,boolean) FROM PUBLIC,anon,authenticated;

-- Normal assessment always honors reconciliation holds. Only the protected replacement
-- transaction may compute a candidate while a discrepancy is open; this is not approval.
CREATE OR REPLACE FUNCTION data_centre_private.assess_supplier_import_invoice(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $$
BEGIN
 IF auth.uid() IS NULL OR NOT coalesce(data_centre_private.can_access(),false) THEN RAISE EXCEPTION 'Data Centre access required' USING ERRCODE='42501'; END IF;
 RETURN data_centre_private.assess_supplier_import_invoice_core(p,true);
END $$;

CREATE FUNCTION data_centre_private.supplier_revision_assessment(p_prior uuid,p_case uuid,p_invoice jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=''
AS $$
DECLARE prior public.data_centre_supplier_import_staging%ROWTYPE; checked jsonb;
BEGIN
 SELECT * INTO prior FROM public.data_centre_supplier_import_staging WHERE id=p_prior;
 IF NOT FOUND THEN RETURN jsonb_build_object('status','review','message','Prior extraction not found.'); END IF;
 IF prior.revision_no>=1000 OR EXISTS(SELECT 1 FROM public.data_centre_supplier_import_staging child WHERE child.supersedes_stage_id=prior.id) THEN
   RETURN jsonb_build_object('status','review','message','Use the current revision.');
 END IF;
 IF EXISTS(SELECT 1 FROM public.data_centre_supplier_import_receipts r WHERE r.xero_invoice_id=prior.xero_invoice_id) THEN
   RETURN jsonb_build_object('status','review','message','Posted invoices require a separate financial correction process.');
 END IF;
 IF NOT EXISTS(SELECT 1 FROM public.data_centre_supplier_reconciliation_cases c WHERE c.id=p_case AND c.xero_invoice_id=prior.xero_invoice_id AND c.category IN ('invoice_identity','extraction','vehicle','price_or_vat','credit_or_overhead','other')
   AND NOT EXISTS(SELECT 1 FROM public.data_centre_supplier_reconciliation_resolutions r WHERE r.case_id=c.id)) THEN
   RETURN jsonb_build_object('status','review','message','A matching open extraction-correction case is required.');
 END IF;
 IF p_invoice IS NULL OR jsonb_typeof(p_invoice)<>'object' OR octet_length(p_invoice::text)>260000 OR
   lower(p_invoice->>'source_sha256') IS DISTINCT FROM prior.source_sha256 OR p_invoice->>'source_system' IS DISTINCT FROM prior.invoice_payload->>'source_system' OR
   p_invoice->>'source_document_id' IS DISTINCT FROM prior.invoice_payload->>'source_document_id' THEN
   RETURN jsonb_build_object('status','review','message','The replacement must describe the same original file and source reference.');
 END IF;
 IF jsonb_build_array(p_invoice->'supplier',p_invoice->'invoice_number',p_invoice->'invoice_date',p_invoice->'currency',p_invoice->'document_kind',p_invoice->'invoice_total_ex_vat',p_invoice->'invoice_total_vat',p_invoice->'invoice_total_inc_vat',p_invoice->'lines') IS NOT DISTINCT FROM
    jsonb_build_array(prior.invoice_payload->'supplier',prior.invoice_payload->'invoice_number',prior.invoice_payload->'invoice_date',prior.invoice_payload->'currency',prior.invoice_payload->'document_kind',prior.invoice_payload->'invoice_total_ex_vat',prior.invoice_payload->'invoice_total_vat',prior.invoice_payload->'invoice_total_inc_vat',prior.invoice_payload->'lines') THEN
   RETURN jsonb_build_object('status','review','message','The extracted data has not changed. Record a case resolution instead.');
 END IF;
 checked:=data_centre_private.assess_supplier_import_invoice_core(p_invoice,false);
 IF checked->>'status' IS DISTINCT FROM 'ready_for_original_review' OR checked->>'xero_invoice_id' IS DISTINCT FROM prior.xero_invoice_id::text THEN
   RETURN jsonb_build_object('status','review','message','Corrected data does not reconcile with the same supplier-register record.','issues',checked->'issues');
 END IF;
 RETURN checked;
END $$;
REVOKE ALL ON FUNCTION data_centre_private.supplier_revision_assessment(uuid,uuid,jsonb) FROM PUBLIC,anon,authenticated;

-- The insert trigger independently checks every new version. Client INSERT privilege remains
-- restricted to invoice_payload only: the controlled function supplies correction provenance.
CREATE OR REPLACE FUNCTION data_centre_private.check_supplier_import_staging()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $$
DECLARE prior public.data_centre_supplier_import_staging%ROWTYPE;
BEGIN
 IF auth.uid() IS NULL OR NOT coalesce(data_centre_private.can_access(),false) THEN RAISE EXCEPTION 'Data Centre access required' USING ERRCODE='42501'; END IF;
 IF NEW.supersedes_stage_id IS NULL THEN
   NEW.server_assessment:=data_centre_private.assess_supplier_import_invoice(NEW.invoice_payload);
 ELSE
   SELECT * INTO prior FROM public.data_centre_supplier_import_staging WHERE id=NEW.supersedes_stage_id FOR UPDATE;
   IF NOT FOUND OR NEW.revision_no<>prior.revision_no+1 THEN RAISE EXCEPTION 'Invalid supplier revision sequence' USING ERRCODE='23514'; END IF;
   NEW.server_assessment:=data_centre_private.supplier_revision_assessment(prior.id,NEW.revision_case_id,NEW.invoice_payload);
 END IF;
 IF NEW.server_assessment->>'status' IS DISTINCT FROM 'ready_for_original_review' THEN RAISE EXCEPTION 'Supplier invoice requires review' USING ERRCODE='23514'; END IF;
 NEW.xero_invoice_id:=(NEW.server_assessment->>'xero_invoice_id')::uuid;
 NEW.staged_by:=auth.uid();
 RETURN NEW;
END $$;

CREATE FUNCTION data_centre_private.revise_supplier_invoice(p_prior_stage_id uuid,p_case_id uuid,p_invoice jsonb,p_note text,p_evidence_reference text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $$
DECLARE prior public.data_centre_supplier_import_staging%ROWTYPE; child public.data_centre_supplier_import_staging%ROWTYPE; assessment jsonb; new_id uuid;
BEGIN
 IF auth.uid() IS NULL OR NOT coalesce(data_centre_private.can_access(),false) THEN RAISE EXCEPTION 'Data Centre access required' USING ERRCODE='42501'; END IF;
 IF p_prior_stage_id IS NULL OR p_case_id IS NULL OR coalesce(char_length(btrim(p_note)),0) NOT BETWEEN 10 AND 2000 OR coalesce(char_length(btrim(p_evidence_reference)),0) NOT BETWEEN 1 AND 400 THEN
   RETURN jsonb_build_object('status','review','message','Correction explanation, evidence reference and open case are required.');
 END IF;
 PERFORM set_config('lock_timeout','3000',true);
 LOCK TABLE public.data_centre_supplier_documents IN SHARE ROW EXCLUSIVE MODE;
 LOCK TABLE public.data_centre_part_purchases IN SHARE ROW EXCLUSIVE MODE;
 SELECT * INTO prior FROM public.data_centre_supplier_import_staging WHERE id=p_prior_stage_id FOR UPDATE;
 IF NOT FOUND THEN RETURN jsonb_build_object('status','review','message','Prior extraction not found.'); END IF;
 SELECT * INTO child FROM public.data_centre_supplier_import_staging WHERE supersedes_stage_id=prior.id;
 IF FOUND THEN
   IF child.invoice_payload=p_invoice AND child.revision_case_id=p_case_id AND child.revision_note=btrim(p_note) AND child.revision_evidence_reference=btrim(p_evidence_reference) THEN
     RETURN jsonb_build_object('status','already_revised','stage_id',child.id,'prior_stage_id',prior.id,'revision_no',child.revision_no,'purchase_rows_written',0);
   END IF;
   RETURN jsonb_build_object('status','conflict','message','A newer revision already exists. No historical data was replaced.');
 END IF;
 assessment:=data_centre_private.supplier_revision_assessment(prior.id,p_case_id,p_invoice);
 IF assessment->>'status' IS DISTINCT FROM 'ready_for_original_review' THEN RETURN assessment; END IF;
 INSERT INTO public.data_centre_supplier_import_staging(invoice_payload,revision_no,supersedes_stage_id,revision_case_id,revision_note,revision_evidence_reference)
 VALUES(p_invoice,prior.revision_no+1,prior.id,p_case_id,btrim(p_note),btrim(p_evidence_reference))
 RETURNING id INTO new_id;
 RETURN jsonb_build_object('status','revised','prior_stage_id',prior.id,'stage_id',new_id,'revision_no',prior.revision_no+1,'purchase_rows_written',0);
END $$;
CREATE FUNCTION public.data_centre_revise_supplier_invoice(p_prior_stage_id uuid,p_case_id uuid,p_invoice jsonb,p_note text,p_evidence_reference text)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path=''
AS $$ SELECT data_centre_private.revise_supplier_invoice(p_prior_stage_id,p_case_id,p_invoice,p_note,p_evidence_reference) $$;
REVOKE ALL ON FUNCTION data_centre_private.revise_supplier_invoice(uuid,uuid,jsonb,text,text),public.data_centre_revise_supplier_invoice(uuid,uuid,jsonb,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION data_centre_private.revise_supplier_invoice(uuid,uuid,jsonb,text,text),public.data_centre_revise_supplier_invoice(uuid,uuid,jsonb,text,text) TO authenticated;

CREATE OR REPLACE FUNCTION public.data_centre_stage_supplier_invoice(p_invoice jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $$
DECLARE assessment jsonb; prior public.data_centre_supplier_import_staging%ROWTYPE; new_id uuid; fingerprint text; register_id uuid;
BEGIN
  IF auth.uid() IS NULL OR NOT coalesce(data_centre_private.can_access(),false) THEN RAISE EXCEPTION 'Data Centre access required' USING ERRCODE='42501'; END IF;
  fingerprint:=lower(coalesce(p_invoice->>'source_sha256',''));
  IF fingerprint ~ '^[a-f0-9]{64}$' THEN
    SELECT * INTO prior FROM public.data_centre_supplier_import_staging WHERE source_sha256=fingerprint ORDER BY revision_no DESC LIMIT 1;
    IF FOUND THEN
      IF prior.invoice_payload=p_invoice THEN RETURN jsonb_build_object('status','already_staged','stage_id',prior.id,'source_sha256',fingerprint); END IF;
      RETURN jsonb_build_object('status','conflict','source_sha256',fingerprint,'issues',data_centre_private.supplier_import_issue('fingerprint_conflict','This file fingerprint is already staged with different extracted values. No row was replaced.'));
    END IF;
  END IF;
  assessment:=data_centre_private.assess_supplier_import_invoice(p_invoice);
  IF assessment->>'status'<>'ready_for_original_review' THEN RETURN jsonb_build_object('status','review','source_sha256',fingerprint,'issues',assessment->'issues'); END IF;
  register_id:=(assessment->>'xero_invoice_id')::uuid;
  BEGIN
    INSERT INTO public.data_centre_supplier_import_staging(invoice_payload) VALUES(p_invoice) ON CONFLICT DO NOTHING RETURNING id INTO new_id;
  EXCEPTION WHEN check_violation THEN
    RETURN jsonb_build_object('status','review','source_sha256',fingerprint,'issues',data_centre_private.supplier_import_issue('changed_during_stage','Server validation changed during staging; refresh and review.'));
  END;
  IF new_id IS NOT NULL THEN RETURN jsonb_build_object('status','staged','stage_id',new_id,'source_sha256',fingerprint); END IF;
  SELECT * INTO prior FROM public.data_centre_supplier_import_staging WHERE source_sha256=fingerprint OR xero_invoice_id=register_id ORDER BY revision_no DESC,staged_at DESC LIMIT 1;
  IF FOUND AND prior.invoice_payload=p_invoice THEN RETURN jsonb_build_object('status','already_staged','stage_id',prior.id,'source_sha256',fingerprint); END IF;
  RETURN jsonb_build_object('status','conflict','source_sha256',fingerprint,'issues',data_centre_private.supplier_import_issue('reference_conflict','This original or register record already has a staged extraction. No row was replaced.'));
END $$;

CREATE OR REPLACE FUNCTION data_centre_private.review_supplier_original(p_stage_id uuid,p_source_sha256 text,p_file_name text,p_file_bytes bigint,p_checks jsonb)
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
  IF EXISTS(SELECT 1 FROM public.data_centre_supplier_import_staging child WHERE child.supersedes_stage_id=s.id) THEN RETURN jsonb_build_object('status','review','message','This extraction has been superseded. Review the current revision.','purchase_rows_written',0); END IF;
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

CREATE OR REPLACE FUNCTION data_centre_private.finalize_supplier_invoice(p_stage_id uuid,p_confirm boolean)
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
  IF EXISTS(SELECT 1 FROM public.data_centre_supplier_import_staging child WHERE child.supersedes_stage_id=s.id) THEN RETURN jsonb_build_object('status','review','message','This extraction has been superseded. Only the current revision may be posted.','purchase_rows_written',0); END IF;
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

COMMENT ON VIEW public.data_centre_supplier_import_revision_queue IS 'Read-only revision history. Current extraction has no successor; prior approvals and payloads are preserved.';
