-- Source retrieval audit only; no automatic registration, original-file approval or posting.
ALTER TABLE public.data_centre_supplier_sync_runs
 ALTER COLUMN recorded_by DROP NOT NULL,
 DROP CONSTRAINT data_centre_supplier_sync_runs_source_mode_check,
 ADD CONSTRAINT data_centre_supplier_sync_runs_actor_mode_check CHECK((source_mode='reviewer_upload' AND recorded_by IS NOT NULL) OR (source_mode='connector_retrieval' AND recorded_by IS NULL));

CREATE FUNCTION data_centre_private.record_supplier_sync_run_core(p_account uuid,p_first date,p_through date,p_count integer,p_times jsonb,p_rows jsonb,p_actor uuid,p_mode text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=''
AS $$
DECLARE actor uuid:=p_actor; item jsonb; stamp jsonb; normalized jsonb; times jsonb; fingerprint_key text; v_run_id uuid; saved public.data_centre_supplier_sync_runs%ROWTYPE; register_count integer; counts jsonb; count_distinct integer;
BEGIN
 IF NOT coalesce((p_mode='reviewer_upload' AND actor IS NOT NULL) OR (p_mode='connector_retrieval' AND actor IS NULL),false) THEN RAISE EXCEPTION 'Invalid source audit provenance' USING ERRCODE='42501'; END IF;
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
 fingerprint_key:=encode(sha256(convert_to((jsonb_build_object('account',p_account,'first',p_first,'through',p_through,'rows',normalized,'times',times)||CASE WHEN p_mode='connector_retrieval' THEN jsonb_build_object('mode',p_mode) ELSE '{}'::jsonb END)::text,'UTF8')),'hex');
 -- Short shared register lock preserves snapshot consistency across the history/queue insert.
 PERFORM set_config('lock_timeout','3000',true);
 LOCK TABLE public.data_centre_supplier_documents IN SHARE MODE;
 SELECT count(*) INTO register_count FROM public.data_centre_supplier_documents;
 INSERT INTO public.data_centre_supplier_sync_runs(source_account,period_start,period_through,source_count,register_count,recorded_by,fingerprint,fetch_times,source_snapshot,source_mode)
 VALUES(p_account,p_first,p_through,p_count,register_count,actor,fingerprint_key,times,normalized,p_mode) ON CONFLICT(fingerprint) DO NOTHING RETURNING id INTO v_run_id;
 IF v_run_id IS NULL THEN
   SELECT * INTO saved FROM public.data_centre_supplier_sync_runs WHERE fingerprint=fingerprint_key;
   IF NOT FOUND OR saved.source_snapshot IS DISTINCT FROM normalized OR saved.fetch_times IS DISTINCT FROM times OR saved.source_mode IS DISTINCT FROM p_mode OR saved.source_account IS DISTINCT FROM p_account OR saved.period_start IS DISTINCT FROM p_first OR saved.period_through IS DISTINCT FROM p_through THEN RAISE EXCEPTION 'Source snapshot conflict'; END IF;
   SELECT coalesce(jsonb_object_agg(comparison_status,n),'{}') INTO counts FROM (SELECT comparison_status,count(*) n FROM public.data_centre_supplier_sync_candidates WHERE data_centre_supplier_sync_candidates.run_id=saved.id GROUP BY comparison_status) c;
   RETURN jsonb_build_object('status','already_recorded','run_id',saved.id,'counts',counts,'source_count',saved.source_count,'register_count',saved.register_count,'source_coverage','unverified','source_mode',p_mode,'purchase_rows_written',0);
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
 RETURN jsonb_build_object('status','recorded','run_id',v_run_id,'counts',counts,'source_count',p_count,'register_count',register_count,'source_coverage','unverified','source_mode',p_mode,'purchase_rows_written',0);
END $$;
REVOKE ALL ON FUNCTION data_centre_private.record_supplier_sync_run_core(uuid,date,date,integer,jsonb,jsonb,uuid,text) FROM PUBLIC,anon,authenticated,service_role;

-- Preserve the existing reviewer's authenticated browser entry point.
CREATE OR REPLACE FUNCTION data_centre_private.record_supplier_sync_run(p_account uuid,p_first date,p_through date,p_count integer,p_times jsonb,p_rows jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $$ DECLARE actor uuid:=auth.uid(); BEGIN
 IF actor IS NULL OR NOT coalesce(data_centre_private.can_access(),false) THEN RAISE EXCEPTION 'Data Centre access required' USING ERRCODE='42501'; END IF;
 RETURN data_centre_private.record_supplier_sync_run_core(p_account,p_first,p_through,p_count,p_times,p_rows,actor,'reviewer_upload');
END $$;
REVOKE ALL ON FUNCTION data_centre_private.record_supplier_sync_run(uuid,date,date,integer,jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION data_centre_private.record_supplier_sync_run(uuid,date,date,integer,jsonb,jsonb) TO authenticated;

CREATE TABLE public.data_centre_supplier_retrieval_attempts (
 attempt_key text PRIMARY KEY CHECK(attempt_key ~ '^(pilot|monthly):[0-9]{4}-[0-9]{2}(-[0-9]{2})?:[0-9]{4}-[0-9]{2}:[1-3]$'),
 source_account uuid NOT NULL,
 period_start date NOT NULL,
 period_through date NOT NULL,
 outcome text NOT NULL CHECK(outcome IN ('completed','empty','pending','provider_error','invalid_response','unavailable')),
 source_count integer CHECK(source_count BETWEEN 0 AND 10000),
 sync_run_id uuid REFERENCES public.data_centre_supplier_sync_runs(id),
 request_fingerprint text NOT NULL CHECK(request_fingerprint ~ '^[0-9a-f]{64}$'),
 recorded_at timestamptz NOT NULL DEFAULT now(),
 CHECK((outcome='completed' AND source_count IS NOT NULL AND source_count>0 AND sync_run_id IS NOT NULL) OR (outcome='empty' AND source_count IS NOT NULL AND source_count=0 AND sync_run_id IS NOT NULL) OR (outcome IN ('pending','provider_error','invalid_response','unavailable') AND source_count IS NULL AND sync_run_id IS NULL)),
 CHECK(extract(day from period_start)=1 AND period_through>=period_start AND period_through<(period_start+interval '1 month')::date)
);
CREATE INDEX data_centre_supplier_retrieval_attempts_run_idx ON public.data_centre_supplier_retrieval_attempts(sync_run_id);
CREATE INDEX data_centre_supplier_retrieval_attempts_time_idx ON public.data_centre_supplier_retrieval_attempts(recorded_at DESC);
ALTER TABLE public.data_centre_supplier_retrieval_attempts ENABLE ROW LEVEL SECURITY;
CREATE POLICY data_centre_retrieval_attempts_read ON public.data_centre_supplier_retrieval_attempts FOR SELECT TO authenticated USING ((SELECT data_centre_private.can_access()));
REVOKE ALL ON public.data_centre_supplier_retrieval_attempts FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT ON public.data_centre_supplier_retrieval_attempts TO authenticated;

-- Restricted to the existing platform administrative connection. No public RPC, no user impersonation.
-- An outcome entry is an audit event, not authentication of the source or a posting authorization.
CREATE FUNCTION data_centre_private.record_supplier_retrieval_attempt(p_attempt_key text,p_account uuid,p_first date,p_through date,p_outcome text,p_count integer,p_times jsonb,p_rows jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=''
AS $$
DECLARE prior public.data_centre_supplier_retrieval_attempts%ROWTYPE; receipt jsonb; request_hash text; linked_run uuid; ordered_rows jsonb; ordered_times jsonb;
BEGIN
 IF current_user<>'postgres' OR session_user<>'postgres' OR auth.uid() IS NOT NULL THEN RAISE EXCEPTION 'Administrative connector retrieval only' USING ERRCODE='42501'; END IF;
 IF p_attempt_key IS NULL OR p_attempt_key !~ '^(pilot|monthly):[0-9]{4}-[0-9]{2}(-[0-9]{2})?:[0-9]{4}-[0-9]{2}:[1-3]$' OR split_part(p_attempt_key,':',3)<>to_char(p_first,'YYYY-MM') OR p_account IS DISTINCT FROM 'afd9d182-7e5b-4648-b453-c56988e9180a'::uuid OR p_first IS NULL OR p_through IS NULL OR p_first<'2026-05-01' OR extract(day from p_first)<>1 OR p_through<p_first OR p_through>=(p_first+interval '1 month')::date OR p_through>(now() AT TIME ZONE 'Europe/Dublin')::date OR p_outcome IS NULL OR p_outcome NOT IN ('completed','empty','pending','provider_error','invalid_response','unavailable') THEN RAISE EXCEPTION 'Invalid retrieval scope or outcome' USING ERRCODE='22023'; END IF;
 IF split_part(p_attempt_key,':',1)='monthly' THEN
   IF split_part(p_attempt_key,':',2) !~ '^20[0-9]{2}-(0[1-9]|1[0-2])$' OR p_through<>(p_first+interval '1 month - 1 day')::date OR p_first NOT IN ((split_part(p_attempt_key,':',2)||'-01')::date-interval '1 month',(split_part(p_attempt_key,':',2)||'-01')::date-interval '2 months') OR (split_part(p_attempt_key,':',2)||'-01')::date>date_trunc('month',now() AT TIME ZONE 'Europe/Dublin')::date THEN RAISE EXCEPTION 'Monthly retrieval must target one of the two preceding closed months' USING ERRCODE='22023'; END IF;
 END IF;
 IF p_outcome IN ('completed','empty') THEN
   IF p_count IS NULL OR p_count NOT BETWEEN 0 AND 10000 OR (p_outcome='completed' AND p_count=0) OR (p_outcome='empty' AND p_count<>0) OR p_rows IS NULL OR jsonb_typeof(p_rows)<>'array' OR jsonb_array_length(p_rows)<>p_count OR octet_length(p_rows::text)>3000000 OR p_times IS NULL OR jsonb_typeof(p_times)<>'array' OR octet_length(p_times::text)>400000 THEN RAISE EXCEPTION 'Invalid completed retrieval data' USING ERRCODE='22023'; END IF;
   SELECT coalesce(jsonb_agg(value ORDER BY value->>'xero_invoice_id',value),'[]') INTO ordered_rows FROM jsonb_array_elements(p_rows);
   SELECT coalesce(jsonb_agg(DISTINCT value ORDER BY value),'[]') INTO ordered_times FROM jsonb_array_elements(p_times);
 ELSE
   IF p_count IS NOT NULL OR p_rows IS NOT NULL OR p_times IS NOT NULL THEN RAISE EXCEPTION 'Failed retrieval cannot submit invoice rows' USING ERRCODE='22023'; END IF;
 END IF;
 request_hash:=encode(sha256(convert_to(jsonb_build_object('account',p_account,'first',p_first,'through',p_through,'outcome',p_outcome,'count',p_count,'times',ordered_times,'rows',ordered_rows)::text,'UTF8')),'hex');
 -- Serialize duplicate attempts without touching the invoice register for failed pulls.
 PERFORM set_config('lock_timeout','3000',true);
 PERFORM pg_advisory_xact_lock(hashtextextended('DZ supplier retrieval:'||p_attempt_key,0));
 SELECT * INTO prior FROM public.data_centre_supplier_retrieval_attempts WHERE attempt_key=p_attempt_key;
 IF FOUND THEN
   IF prior.request_fingerprint IS DISTINCT FROM request_hash THEN RAISE EXCEPTION 'Retrieval attempt key already used for a different payload' USING ERRCODE='22023'; END IF;
   RETURN jsonb_build_object('status','already_recorded','attempt_key',prior.attempt_key,'outcome',prior.outcome,'sync_run_id',prior.sync_run_id,'source_count',prior.source_count,'source_coverage','unverified','purchase_rows_written',0);
 END IF;
 IF p_outcome IN ('completed','empty') THEN
   receipt:=data_centre_private.record_supplier_sync_run_core(p_account,p_first,p_through,p_count,ordered_times,ordered_rows,NULL,'connector_retrieval');
   linked_run:=(receipt->>'run_id')::uuid;
 END IF;
 INSERT INTO public.data_centre_supplier_retrieval_attempts(attempt_key,source_account,period_start,period_through,outcome,source_count,sync_run_id,request_fingerprint)
 VALUES(p_attempt_key,p_account,p_first,p_through,p_outcome,p_count,linked_run,request_hash);
 RETURN jsonb_build_object('status','recorded','attempt_key',p_attempt_key,'outcome',p_outcome,'sync_run_id',linked_run,'source_count',p_count,'comparison',receipt,'source_coverage','unverified','purchase_rows_written',0);
END $$;
REVOKE ALL ON FUNCTION data_centre_private.record_supplier_retrieval_attempt(text,uuid,date,date,text,integer,jsonb,jsonb) FROM PUBLIC,anon,authenticated,service_role;
COMMENT ON TABLE public.data_centre_supplier_retrieval_attempts IS 'Administrative Xero connector retrieval outcome audit. Empty and failed responses do not prove zero invoices. No invoice or purchase changes.';
COMMENT ON TABLE public.data_centre_supplier_sync_runs IS 'Append-only reviewer upload or administrative connector retrieval audit; source authenticity and coverage unverified. No automatic application.';
