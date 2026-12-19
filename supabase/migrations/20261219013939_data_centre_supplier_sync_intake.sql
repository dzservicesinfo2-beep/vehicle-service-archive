-- Additive source-intake audit; no historical register or financial data changes.
-- Recheck eligible source lifecycle at every assessment path.
CREATE OR REPLACE FUNCTION data_centre_private.assess_supplier_import_invoice_core(p jsonb,p_check_holds boolean)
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
      IF ledger.xero_status IS NULL OR ledger.xero_status NOT IN ('AUTHORISED','PAID') THEN
        issues:=issues||data_centre_private.supplier_import_issue('source_lifecycle','Xero supplier record must be AUTHORISED or PAID before controlled parts staging, approval or posting. Draft, submitted, deleted, voided and unknown statuses require review.');
      END IF;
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


CREATE TABLE public.data_centre_supplier_sync_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_account uuid NOT NULL,
  period_start date NOT NULL,
  period_through date NOT NULL,
  source_count integer NOT NULL CHECK(source_count BETWEEN 0 AND 10000),
  register_count integer NOT NULL CHECK(register_count>=0),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  recorded_by uuid NOT NULL REFERENCES auth.users(id),
  fingerprint text NOT NULL UNIQUE CHECK(fingerprint ~ '^[0-9a-f]{64}$'),
  source_coverage text NOT NULL DEFAULT 'unverified' CHECK(source_coverage='unverified'),
  source_mode text NOT NULL DEFAULT 'reviewer_upload' CHECK(source_mode='reviewer_upload'),
  fetch_times jsonb NOT NULL,
  source_snapshot jsonb NOT NULL,
  CHECK(extract(day from period_start)=1 AND period_through>=period_start AND period_through<(period_start+interval '1 month')::date),
  CHECK(jsonb_typeof(source_snapshot)='array' AND jsonb_array_length(source_snapshot)=source_count),
  CHECK(jsonb_typeof(fetch_times)='array')
);
CREATE INDEX data_centre_supplier_sync_runs_month_idx ON public.data_centre_supplier_sync_runs(period_start,recorded_at DESC);
CREATE INDEX data_centre_supplier_sync_runs_actor_idx ON public.data_centre_supplier_sync_runs(recorded_by);
CREATE TABLE public.data_centre_supplier_sync_candidates (
  run_id uuid NOT NULL REFERENCES public.data_centre_supplier_sync_runs(id),
  xero_invoice_id uuid NOT NULL,
  comparison_status text NOT NULL CHECK(comparison_status IN ('new_record','changed','unchanged','not_returned')),
  source_values jsonb,
  register_values jsonb,
  issue_codes text[] NOT NULL DEFAULT '{}',
  PRIMARY KEY(run_id,xero_invoice_id),
  CHECK((source_values IS NULL)=(comparison_status='not_returned')),
  CHECK((register_values IS NULL)=(comparison_status='new_record'))
);
ALTER TABLE public.data_centre_supplier_sync_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.data_centre_supplier_sync_candidates ENABLE ROW LEVEL SECURITY;
CREATE POLICY data_centre_sync_runs_read ON public.data_centre_supplier_sync_runs FOR SELECT TO authenticated USING ((SELECT data_centre_private.can_access()));
CREATE POLICY data_centre_sync_candidates_read ON public.data_centre_supplier_sync_candidates FOR SELECT TO authenticated USING ((SELECT data_centre_private.can_access()));
REVOKE ALL ON public.data_centre_supplier_sync_runs,public.data_centre_supplier_sync_candidates FROM PUBLIC,anon,authenticated;
GRANT SELECT ON public.data_centre_supplier_sync_runs,public.data_centre_supplier_sync_candidates TO authenticated;

-- Minimal source record normalization: no raw contact details or client comparison claims retained.
CREATE FUNCTION data_centre_private.sync_metadata(p jsonb)
RETURNS jsonb LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path=''
AS $$ SELECT jsonb_build_object(
 'supplier',CASE WHEN jsonb_typeof(p->'supplier')='string' AND char_length(btrim(p->>'supplier')) BETWEEN 1 AND 250 THEN btrim(p->>'supplier') END,
 'invoice_number',CASE WHEN jsonb_typeof(p->'invoice_number')='string' AND char_length(btrim(p->>'invoice_number')) BETWEEN 1 AND 180 THEN btrim(p->>'invoice_number') END,
 'invoice_date',p->>'invoice_date',
 'currency',CASE WHEN p->>'currency' ~ '^[A-Z]{3}$' THEN p->>'currency' END,
 'invoice_total',CASE WHEN p->>'invoice_total' ~ '^-?[0-9]{1,12}(\.[0-9]{1,2})?$' THEN (p->>'invoice_total')::numeric(14,2) END,
 'xero_status',CASE WHEN p->>'xero_status' IN ('DRAFT','SUBMITTED','AUTHORISED','PAID','DELETED','VOIDED') THEN p->>'xero_status' END,
 'has_attachment',CASE WHEN jsonb_typeof(p->'has_attachment')='boolean' THEN (p->>'has_attachment')::boolean END) $$;
REVOKE ALL ON FUNCTION data_centre_private.sync_metadata(jsonb) FROM PUBLIC,anon,authenticated;

CREATE FUNCTION data_centre_private.record_supplier_sync_run(p_account uuid,p_first date,p_through date,p_count integer,p_times jsonb,p_rows jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $$
DECLARE actor uuid:=auth.uid(); item jsonb; stamp jsonb; normalized jsonb; times jsonb; fingerprint_key text; v_run_id uuid; saved public.data_centre_supplier_sync_runs%ROWTYPE; register_count integer; counts jsonb; count_distinct integer;
BEGIN
 IF actor IS NULL OR NOT coalesce(data_centre_private.can_access(),false) THEN RAISE EXCEPTION 'Data Centre access required' USING ERRCODE='42501'; END IF;
 IF p_account IS DISTINCT FROM 'afd9d182-7e5b-4648-b453-c56988e9180a'::uuid OR p_first IS NULL OR p_through IS NULL OR p_first<'2026-05-01' OR p_first<>date_trunc('month',p_first)::date OR p_through<p_first OR p_through>=(p_first+interval '1 month')::date OR p_through>(now() AT TIME ZONE 'Europe/Dublin')::date THEN
   RAISE EXCEPTION 'Invalid organisation or invoice period' USING ERRCODE='22023'; END IF;
 IF p_rows IS NULL OR jsonb_typeof(p_rows)<>'array' OR p_count IS NULL OR p_count NOT BETWEEN 0 AND 10000 OR jsonb_array_length(p_rows)<>p_count OR octet_length(p_rows::text)>3000000 OR p_times IS NULL OR jsonb_typeof(p_times)<>'array' OR octet_length(p_times::text)>400000 OR (p_count>0 AND jsonb_array_length(p_times)=0) THEN
   RAISE EXCEPTION 'Incomplete or invalid source snapshot' USING ERRCODE='22023'; END IF;
 FOR stamp IN SELECT value FROM jsonb_array_elements(p_times) LOOP
   IF jsonb_typeof(stamp)<>'string' OR trim(both '"' from stamp::text) !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|\+00:00)?$' THEN RAISE EXCEPTION 'Invalid source fetch timestamp' USING ERRCODE='22023'; END IF;
   PERFORM (trim(both '"' from stamp::text))::timestamp;
 END LOOP;
 FOR item IN SELECT value FROM jsonb_array_elements(p_rows) LOOP
   IF jsonb_typeof(item)<>'object' OR NOT (item ?& ARRAY['xero_invoice_id','supplier','invoice_number','invoice_date','currency','invoice_total','xero_status','has_attachment']) OR coalesce(item->>'xero_invoice_id','') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' OR coalesce(item->>'invoice_date','') !~ '^\d{4}-\d{2}-\d{2}$' THEN
     RAISE EXCEPTION 'Invalid source invoice record' USING ERRCODE='22023'; END IF;
   IF (item->>'invoice_date')::date<p_first OR (item->>'invoice_date')::date>p_through THEN RAISE EXCEPTION 'Source invoice outside requested period' USING ERRCODE='22023'; END IF;
 END LOOP;
 SELECT count(DISTINCT (value->>'xero_invoice_id')::uuid),coalesce(jsonb_agg(data_centre_private.sync_metadata(value)||jsonb_build_object('xero_invoice_id',(value->>'xero_invoice_id')::uuid) ORDER BY (value->>'xero_invoice_id')::uuid),'[]'::jsonb) INTO count_distinct,normalized FROM jsonb_array_elements(p_rows);
 IF count_distinct<>p_count THEN RAISE EXCEPTION 'Repeated source invoice ID' USING ERRCODE='22023'; END IF;
 SELECT coalesce(jsonb_agg(v ORDER BY v),'[]'::jsonb) INTO times FROM (SELECT DISTINCT value AS v FROM jsonb_array_elements(p_times)) s;
 fingerprint_key:=encode(sha256(convert_to(jsonb_build_object('account',p_account,'first',p_first,'through',p_through,'rows',normalized,'times',times)::text,'UTF8')),'hex');
 -- Short shared register lock preserves snapshot consistency across the history/queue insert.
 PERFORM set_config('lock_timeout','3000',true);
 LOCK TABLE public.data_centre_supplier_documents IN SHARE MODE;
 SELECT count(*) INTO register_count FROM public.data_centre_supplier_documents;
 INSERT INTO public.data_centre_supplier_sync_runs(source_account,period_start,period_through,source_count,register_count,recorded_by,fingerprint,fetch_times,source_snapshot)
 VALUES(p_account,p_first,p_through,p_count,register_count,actor,fingerprint_key,times,normalized) ON CONFLICT(fingerprint) DO NOTHING RETURNING id INTO v_run_id;
 IF v_run_id IS NULL THEN
   SELECT * INTO saved FROM public.data_centre_supplier_sync_runs WHERE fingerprint=fingerprint_key;
   IF NOT FOUND OR saved.source_snapshot IS DISTINCT FROM normalized OR saved.fetch_times IS DISTINCT FROM times OR saved.source_account IS DISTINCT FROM p_account OR saved.period_start IS DISTINCT FROM p_first OR saved.period_through IS DISTINCT FROM p_through THEN RAISE EXCEPTION 'Source snapshot conflict'; END IF;
   SELECT coalesce(jsonb_object_agg(comparison_status,n),'{}') INTO counts FROM (SELECT comparison_status,count(*) n FROM public.data_centre_supplier_sync_candidates WHERE data_centre_supplier_sync_candidates.run_id=saved.id GROUP BY comparison_status) c;
   RETURN jsonb_build_object('status','already_recorded','run_id',saved.id,'counts',counts,'source_count',saved.source_count,'register_count',saved.register_count,'source_coverage','unverified','purchase_rows_written',0);
 END IF;
 -- Include old and new reference pairs in the duplication check; never infer absence means deletion.
 WITH incoming AS (SELECT (value->>'xero_invoice_id')::uuid AS id,value-'xero_invoice_id' AS meta FROM jsonb_array_elements(normalized)),
 ledger AS (SELECT d.xero_invoice_id AS id,d.invoice_date,data_centre_private.sync_metadata(to_jsonb(d)) AS meta FROM public.data_centre_supplier_documents d),
 ref_pairs AS (SELECT id,data_centre_private.supplier_import_norm(meta->>'supplier') s,data_centre_private.supplier_import_norm(meta->>'invoice_number') r FROM incoming UNION SELECT id,data_centre_private.supplier_import_norm(meta->>'supplier'),data_centre_private.supplier_import_norm(meta->>'invoice_number') FROM ledger),
 repeated AS (SELECT s,r FROM ref_pairs WHERE s<>'' AND r<>'' GROUP BY s,r HAVING count(DISTINCT id)>1),
 joined AS (SELECT coalesce(i.id,l.id) id,i.meta after,l.meta before,l.invoice_date FROM incoming i FULL JOIN ledger l ON l.id=i.id WHERE i.id IS NOT NULL OR l.invoice_date BETWEEN p_first AND p_through)
 INSERT INTO public.data_centre_supplier_sync_candidates(run_id,xero_invoice_id,comparison_status,source_values,register_values,issue_codes)
 SELECT v_run_id,j.id,CASE WHEN j.after IS NULL THEN 'not_returned' WHEN j.before IS NULL THEN 'new_record' WHEN j.after=j.before THEN 'unchanged' ELSE 'changed' END,j.after,j.before,
 CASE WHEN j.after IS NULL THEN ARRAY['source_coverage_unverified'] ELSE array_remove(ARRAY[
 CASE WHEN EXISTS(SELECT 1 FROM jsonb_each(j.after) p WHERE p.value='null'::jsonb) THEN 'incomplete_metadata' END,
 CASE WHEN (j.after->>'invoice_total')::numeric<0 THEN 'negative_total' END,
 CASE WHEN coalesce(j.after->>'xero_status','') NOT IN ('AUTHORISED','PAID') THEN 'source_lifecycle' END,
 CASE WHEN j.after->>'has_attachment'='false' THEN 'attachment_not_reported' END,
 CASE WHEN EXISTS(SELECT 1 FROM repeated x WHERE x.s=data_centre_private.supplier_import_norm(j.after->>'supplier') AND x.r=data_centre_private.supplier_import_norm(j.after->>'invoice_number')) THEN 'repeated_reference' END],NULL) END
 FROM joined j;
 SELECT coalesce(jsonb_object_agg(comparison_status,n),'{}') INTO counts FROM (SELECT comparison_status,count(*) n FROM public.data_centre_supplier_sync_candidates c WHERE c.run_id=v_run_id GROUP BY comparison_status) c;
 RETURN jsonb_build_object('status','recorded','run_id',v_run_id,'counts',counts,'source_count',p_count,'register_count',register_count,'source_coverage','unverified','purchase_rows_written',0);
END $$;
-- Public wrapper is invoker; protected implementation still checks authorised user.
CREATE FUNCTION public.data_centre_record_supplier_sync_run(p_account uuid,p_first date,p_through date,p_count integer,p_times jsonb,p_rows jsonb)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$ SELECT data_centre_private.record_supplier_sync_run(p_account,p_first,p_through,p_count,p_times,p_rows) $$;
REVOKE ALL ON FUNCTION data_centre_private.record_supplier_sync_run(uuid,date,date,integer,jsonb,jsonb),public.data_centre_record_supplier_sync_run(uuid,date,date,integer,jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION data_centre_private.record_supplier_sync_run(uuid,date,date,integer,jsonb,jsonb),public.data_centre_record_supplier_sync_run(uuid,date,date,integer,jsonb,jsonb) TO authenticated;
COMMENT ON TABLE public.data_centre_supplier_sync_runs IS 'Immutable reviewer-supplied snapshot audit; source authenticity and coverage unverified. No automatic application.';
COMMENT ON TABLE public.data_centre_supplier_sync_candidates IS 'Server-computed historical comparison candidates. No register or financial updates.';

-- Reflect the lifecycle gate in the existing monitor; keep all old columns in order.
-- Read-only supplier import monitoring. Exactly one row per Xero supplier-register ID.
-- Statuses reflect recorded evidence, not proof of Hubdoc completeness.
CREATE OR REPLACE VIEW public.data_centre_supplier_import_monitor WITH(security_invoker=true) AS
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
   WHEN receipt_stage_id IS NOT NULL AND (coalesce(lifecycle.xero_status,'') NOT IN ('AUTHORISED','PAID') OR receipt_integrity_conflict OR open_case_count>0 OR possible_duplicate OR needs_reconciliation OR same_reference_records>1 OR current_stage_metadata_conflict OR register_identity_incomplete) THEN 'posted_review'
   WHEN receipt_stage_id IS NOT NULL THEN 'posted'
   WHEN import_status='extracted' OR linked_purchase_rows>0 OR reference_purchase_rows>0 OR xero_source_rows>0 THEN 'legacy_review'
   WHEN open_case_count>0 OR possible_duplicate OR needs_reconciliation OR same_reference_records>1 OR register_identity_incomplete OR current_stage_metadata_conflict OR import_status='review' OR (import_status='excluded' AND current_stage_id IS NOT NULL) THEN 'reconciliation'
   WHEN import_status='excluded' THEN 'excluded'
   WHEN coalesce(lifecycle.xero_status,'') NOT IN ('AUTHORISED','PAID') THEN 'reconciliation'
   WHEN original_reviewed_at IS NOT NULL THEN 'approved'
   WHEN current_stage_id IS NOT NULL THEN 'awaiting_review'
   ELSE 'awaiting_extraction'
 END AS monitor_status, lifecycle.xero_status, (coalesce(lifecycle.xero_status,'') NOT IN ('AUTHORISED','PAID')) AS source_lifecycle_blocked
FROM evidence e JOIN (SELECT xero_invoice_id AS lifecycle_id,xero_status FROM public.data_centre_supplier_documents) lifecycle ON lifecycle.lifecycle_id=e.xero_invoice_id;
REVOKE ALL ON public.data_centre_supplier_import_monitor FROM PUBLIC,anon,authenticated;
GRANT SELECT ON public.data_centre_supplier_import_monitor TO authenticated;
COMMENT ON VIEW public.data_centre_supplier_import_monitor IS 'One row per register ID. Receipt-backed posting, current revision, unresolved case flags and conservative source completeness indicators. No data writes.';

