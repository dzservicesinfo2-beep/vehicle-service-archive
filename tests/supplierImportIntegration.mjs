// Generate a rollback-only database integration test from the checked-in migrations.
// The harness copies table definitions only and rewrites every application/auth schema
// reference into disposable test schemas. No live tables or authentic identities are used.
import { readFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'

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

