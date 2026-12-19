// Generate a rollback-only database integration test from the checked-in migrations.
// The harness copies table definitions only and rewrites every application/auth schema
// reference into disposable test schemas. No live tables or authentic identities are used.
import { readFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root=new URL('../',import.meta.url)
const stageFile='supabase/migrations/20261218155027_data_centre_supplier_import_staging.sql'
const postingFile='supabase/migrations/20261218200414_data_centre_supplier_review_and_gated_posting.sql'
const reconciliationFile='supabase/migrations/20261218220851_data_centre_supplier_reconciliation.sql'
const revisionFile='supabase/migrations/20261218222209_data_centre_supplier_extraction_revisions.sql'
const monitorFile='supabase/migrations/20261218223106_data_centre_supplier_import_monitor.sql'
const syncFile='supabase/migrations/20261219013939_data_centre_supplier_sync_intake.sql'
const scheduledFile='supabase/migrations/20261219014712_data_centre_supplier_scheduled_retrieval.sql'
const suffix=randomBytes(5).toString('hex')
const app='dc_sit_'+suffix, priv=app+'_private', auth=app+'_auth'
const rewrite=sql=>{
  const result=sql.replaceAll('data_centre_private.',priv+'.').replaceAll('public.',app+'.').replaceAll('auth.',auth+'.')
  if(/\b(?:data_centre_private|public|auth)\./.test(result))throw Error('Unrewritten schema reference')
  if(/\b(?:DROP\s+SCHEMA|TRUNCATE|ALTER\s+ROLE|CREATE\s+ROLE)\b/i.test(result))throw Error('Unexpected non-fixture operation')
  return result
}
const load=path=>readFileSync(new URL(path,root),'utf8')
const fixture=readFileSync(new URL('supplierImportIntegration.fixtures.sql.in',import.meta.url),'utf8')
const bootstrap=`
CREATE SCHEMA ${app};
CREATE SCHEMA ${priv};
CREATE SCHEMA ${auth};
REVOKE ALL ON SCHEMA ${app},${priv},${auth} FROM PUBLIC;
CREATE TABLE ${app}.data_centre_part_purchases (LIKE public.data_centre_part_purchases INCLUDING ALL);
ALTER TABLE ${app}.data_centre_part_purchases DROP COLUMN supplier_import_stage_id, DROP COLUMN supplier_register_id, DROP COLUMN supplier_part_number;
CREATE TABLE ${app}.data_centre_supplier_documents (LIKE public.data_centre_supplier_documents INCLUDING ALL);
CREATE TABLE ${auth}.users(id uuid PRIMARY KEY, allowed boolean NOT NULL);
CREATE FUNCTION ${auth}.uid() RETURNS uuid LANGUAGE sql STABLE SET search_path='' AS $$ SELECT nullif(current_setting('dc_sit.actor',true),'')::uuid $$;
CREATE FUNCTION ${priv}.can_access() RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$ SELECT coalesce((SELECT allowed FROM ${auth}.users WHERE id=${auth}.uid()),false) $$;
CREATE FUNCTION ${priv}.check_ok(p boolean,label text) RETURNS void LANGUAGE plpgsql SET search_path='' AS $$ BEGIN IF p IS DISTINCT FROM true THEN RAISE EXCEPTION 'Integration assertion failed: %',label; END IF; END $$;
`
const fixtureSql=fixture.replaceAll('__TEST_APP__',app).replaceAll('__TEST_PRIVATE__',priv).replaceAll('__TEST_AUTH__',auth)
if(/\b(?:data_centre_private|public|auth)\./.test(fixtureSql)||/__TEST_(?:APP|PRIVATE|AUTH)__/.test(fixtureSql))throw Error('Unsafe or unrewritten fixture reference')
const migrationSql=[rewrite(load(stageFile)),rewrite(load(postingFile)),rewrite(load(reconciliationFile)),rewrite(load(revisionFile)),rewrite(load(monitorFile)),rewrite(load(syncFile)),rewrite(load(scheduledFile))]
const wrap=(delimiter,sql)=>{
  if(sql.includes(delimiter))throw Error('Unexpected dollar quote delimiter')
  return 'EXECUTE '+delimiter+sql+delimiter+';'
}
// Optional real cross-language handoff exercise, still using only the generated
// fictional PDF and the disposable fixture database. Encode JSON as data, not SQL.
let handoffSql=''
if(process.argv.includes('--with-offline-handoff')){
  const fixture=JSON.parse(execFileSync('python3',[fileURLToPath(new URL('supplier_handoff_fixture.py',import.meta.url))],{encoding:'utf8'}))
  if(fixture.receipt.prepared!==1||fixture.receipt.financial_rows_written!==0||fixture.batch.invoices.length!==1||fixture.documents.length!==1)throw Error('Invalid synthetic handoff fixture')
  const encoded=Buffer.from(JSON.stringify(fixture),'utf8').toString('base64')
  if(!/^[A-Za-z0-9+/=]+$/.test(encoded))throw Error('Invalid fixture encoding')
  handoffSql=`
DO $handoff_fixture$
DECLARE actor uuid:=gen_random_uuid(); f jsonb:=convert_from(decode('${encoded}','base64'),'UTF8')::jsonb;
  invoice jsonb:=f->'batch'->'invoices'->0; d jsonb:=f->'documents'->0; r jsonb;
  register_id uuid:=(d->>'xero_invoice_id')::uuid; stage uuid; counts integer; checked jsonb; part jsonb;
BEGIN
  INSERT INTO ${auth}.users(id,allowed) VALUES(actor,true);
  PERFORM set_config('dc_sit.actor',actor::text,true);
  UPDATE ${priv}.supplier_import_control SET posting_enabled=false WHERE singleton;
  SELECT count(*) INTO counts FROM ${app}.data_centre_part_purchases;
  INSERT INTO ${app}.data_centre_supplier_documents(xero_invoice_id,supplier,invoice_number,invoice_date,currency,invoice_total,xero_status)
    VALUES(register_id,d->>'supplier',d->>'invoice_number',(d->>'invoice_date')::date,d->>'currency',(d->>'invoice_total')::numeric,d->>'xero_status');
  r:=${app}.data_centre_stage_supplier_batch(f->'batch'->'invoices');
  PERFORM ${priv}.check_ok(r->>'purchase_rows_written'='0' AND r->'results'->0->>'status'='staged','PDF handoff through existing batch RPC stages only');
  stage:=(r->'results'->0->>'stage_id')::uuid;
  SELECT server_assessment INTO checked FROM ${app}.data_centre_supplier_import_staging WHERE id=stage AND xero_invoice_id=register_id AND invoice_payload=invoice;
  PERFORM ${priv}.check_ok(checked->>'status'='ready_for_original_review' AND checked->>'original_verification'='not_performed','handoff preserves server original-review requirement');
  PERFORM ${priv}.check_ok(checked->>'part_lines'='1' AND checked->>'non_part_lines'='1' AND jsonb_array_length(checked->'proposed_rows')=1,'delivery reconciled but not a purchase row');
  part:=checked->'proposed_rows'->0;
  PERFORM ${priv}.check_ok((part->>'quantity')::numeric=2 AND (part->>'unit_cost_ex_vat')::numeric=50 AND (part->>'unit_cost_inc_vat')::numeric=61.50 AND (part->>'invoice_vat_rate')::numeric=23,'quantity and unit purchase prices match synthetic original');
  PERFORM ${priv}.check_ok((part->>'recommended_retail')::numeric=70 AND part->>'retail_vat_included'='true' AND part->>'supplier_part_number'='SYN-BEAR-01','printed RRP basis and supplier part number retained');
  PERFORM ${priv}.check_ok(part->>'vehicle_match_status'='invoice_only' AND part->>'vehicle_year_basis'='invoice' AND part->>'model'='Transit','separate archive cross-check does not replace invoice provenance');
  r:=${app}.data_centre_stage_supplier_batch(f->'batch'->'invoices');
  PERFORM ${priv}.check_ok(r->'results'->0->>'status'='already_staged' AND (r->'results'->0->>'stage_id')::uuid=stage,'handoff retry idempotent');
  r:=${app}.data_centre_finalize_supplier_invoice(stage,true);
  PERFORM ${priv}.check_ok(r->>'status'='locked' AND r->>'purchase_rows_written'='0','posting remains locked');
  PERFORM ${priv}.check_ok((SELECT count(*) FROM ${app}.data_centre_part_purchases)=counts AND NOT EXISTS(SELECT 1 FROM ${app}.data_centre_supplier_original_reviews WHERE stage_id=stage) AND NOT EXISTS(SELECT 1 FROM ${app}.data_centre_supplier_import_receipts WHERE stage_id=stage),'handoff creates neither financial rows nor approvals');
END $handoff_fixture$;
`
}
const output=`DO $dc_test_outer$
BEGIN
  BEGIN
    ${wrap('$dc_test_bootstrap$',bootstrap)}
    ${wrap('$dc_test_stage$',migrationSql[0])}
    ${wrap('$dc_test_posting$',migrationSql[1])}
    ${wrap('$dc_test_reconciliation$',migrationSql[2])}
    ${wrap('$dc_test_revision$',migrationSql[3])}
    ${wrap('$dc_test_monitor$',migrationSql[4])}
    ${wrap('$dc_test_sync_intake$',migrationSql[5])}
    ${wrap('$dc_test_scheduled$',migrationSql[6])}
    ${wrap('$dc_test_fixture$',fixtureSql)}
    ${handoffSql?wrap('$dc_test_handoff$',handoffSql):''}
    RAISE SQLSTATE 'PZ001';
  EXCEPTION WHEN SQLSTATE 'PZ001' THEN NULL;
  END;
  IF EXISTS(SELECT 1 FROM pg_namespace WHERE nspname IN ('${app}','${priv}','${auth}')) THEN
    RAISE EXCEPTION 'Integration schemas did not roll back';
  END IF;
END $dc_test_outer$;
SELECT 'ALL integration assertions passed; disposable schemas rolled back' AS result;
`
process.stdout.write(output)

