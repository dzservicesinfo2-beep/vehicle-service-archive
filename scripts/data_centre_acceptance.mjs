// Read-only local acceptance report. Does not talk to the database, provider,
// browser or Vercel. Does not enable posting or make any release decision.
import {readFileSync,readdirSync,statSync,writeFileSync} from 'node:fs'
import {spawnSync} from 'node:child_process'
import {fileURLToPath,pathToFileURL} from 'node:url'
export const REQUIRED_CHECKS=[
  'posting_gate_locked','expected_tables_present','public_tables_rls','anonymous_data_access_denied',
  'expected_views_invoker','anonymous_rpc_denied','controlled_history_direct_writes_denied',
  'private_gate_client_writes_denied','draft_owner_fields_protected','authorised_account_count_expected',
  'monitor_register_reconciles','approved_historical_checklist_recorded','no_disposable_test_schemas'
]
const validCount=v=>Number.isSafeInteger(v)&&v>=0
const validDate=v=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(v)&&Number.isFinite(Date.parse(v))
const countFields=['register_rows','monitor_rows','monitor_distinct','labour_rows','sale_rows','purchase_rows','part_links','fixed_standards','stage_rows','original_reviews','posting_receipts','sync_runs','retrieval_attempts','disposable_schemas','authorised_accounts']
export function evaluateRelease(audit,regression,{now=Date.now(),maxAgeMs=24*60*60*1000}={}){
  if(!audit||audit.schema_version!==1||audit.scope!=='dz_services_data_centre'||!validDate(audit.observed_at))throw Error('Use an actual release_audit result, not an invoice or demo fixture.')
  const age=now-Date.parse(audit.observed_at)
  if(age< -60000||age>maxAgeMs)throw Error('Audit is stale or future-dated; repeat the read-only database check.')
  if(!audit.counts||!countFields.every(k=>validCount(audit.counts[k])))throw Error('Incomplete aggregate counts.')
  const failed=REQUIRED_CHECKS.filter(k=>audit.checks?.[k]!==true)
  const c=audit.counts
  if(c.register_rows!==c.monitor_rows||c.monitor_rows!==c.monitor_distinct||!audit.monitor_statuses||
    !Object.values(audit.monitor_statuses).every(validCount)||Object.values(audit.monitor_statuses).reduce((a,b)=>a+b,0)!==c.register_rows)
    failed.push('aggregate_monitor_counts')
  if(c.authorised_accounts!==2)failed.push('aggregate_authorised_account_count')
  if(c.disposable_schemas!==0)failed.push('aggregate_disposable_schemas')
  if(audit.approval?.decision!=='approved_as_presented'||!validCount(audit.approval.task_count)||audit.approval.task_count===0)
    failed.push('aggregate_checklist_record')
  const goodRegression=regression?.passed===true&&validCount(regression?.javascript?.tests)&&regression.javascript.tests>0&&
    regression.javascript.passed===true&&validCount(regression?.python?.tests)&&regression.python.tests>0&&regression.python.passed===true
  if(!goodRegression)failed.push('local_regression')
  const pilot=audit.pilot
  const pilotAvailable=pilot?.supplier==='Advanced Autoparts'&&pilot.month==='2026-10'&&pilot.proposed_batch_size===5&&
    validCount(pilot.eligible_records)&&validCount(pilot.attachments_reported)&&pilot.attachments_reported<=pilot.eligible_records&&pilot.attachments_reported>=5
  const blockers=[
    'Restore genuine original-document access and verify the source account.',
    'Complete signed-in UI acceptance for the two authorised accounts and a non-authorised account.',
    'Review a representative genuine supplier batch and preserve original evidence.',
    'Complete concurrent-session acceptance in an isolated environment.',
    'Review broader portal security advisories and obtain explicit owner release approval.'
  ]
  if(!pilotAvailable)blockers.unshift('Refresh supplier worklist; five eligible October originals with reported attachments are not available.')
  // Source metadata, local test evidence and schema facts do not prove authentic
  // review. Even an earlier posted receipt does not authorise any additional posting.
  return {schema_version:1,scope:audit.scope,observed_at:audit.observed_at,
    review_only_readiness:failed.length?'hold_failed_preflight':pilotAvailable?'ready_for_controlled_pilot_preparation':'hold_pilot_selection',
    production_posting:audit.checks?.posting_gate_locked===true?'locked':'gate_state_unverified_or_not_locked',
    passed_database_checks:REQUIRED_CHECKS.filter(k=>audit.checks?.[k]===true).length,
    total_database_checks:REQUIRED_CHECKS.length,failed_checks:[...new Set(failed)],
    local_regression:regression,counts:c,approval:audit.approval,pilot:pilotAvailable?pilot:null,
    genuine_original_acceptance: c.original_reviews===0?'not_started':'review_receipts_exist_unverified_for_this_release',
    required_manual_acceptance:blockers,
    financial_rows_written:0,posting_gate_changed:false}
}
export function runLocalRegression(root){
  const testsDir=new URL('tests/',root),paths=readdirSync(testsDir).filter(x=>x.endsWith('.test.mjs')).sort().map(x=>fileURLToPath(new URL(x,testsDir)))
  const js=spawnSync(process.execPath,['--test','--test-reporter=tap',...paths],{cwd:fileURLToPath(root),encoding:'utf8',timeout:120000,maxBuffer:16_000_000})
  const jsTests=Number(js.stdout?.match(/^# tests (\d+)$/m)?.[1]||0),jsPass=Number(js.stdout?.match(/^# pass (\d+)$/m)?.[1]||0)
  const py=spawnSync('python3',['-m','unittest','discover','-s','tests','-p','test_supplier*.py','-q'],{cwd:fileURLToPath(root),encoding:'utf8',timeout:120000,maxBuffer:16_000_000})
  const pyOutput=(py.stdout||'')+'\n'+(py.stderr||''),pyTests=Number(pyOutput.match(/Ran (\d+) tests? in/)?.[1]||0)
  const javascript={tests:jsTests,passed:js.status===0&&jsTests>0&&jsTests===jsPass&&!js.error}
  const python={tests:pyTests,passed:py.status===0&&pyTests>0&&/^OK\s*$/m.test(pyOutput)&&!py.error}
  return {passed:javascript.passed&&python.passed,javascript,python}
}
function main(){
  const [auditPath,outputPath]=process.argv.slice(2)
  if(!auditPath||process.argv.length>4)throw Error('Usage: node scripts/data_centre_acceptance.mjs audit.json [new-report.json]')
  if(statSync(auditPath).size>500000)throw Error('Audit file too large; provide aggregate JSON only.')
  const audit=JSON.parse(readFileSync(auditPath,'utf8')),root=new URL('../',import.meta.url)
  const report=evaluateRelease(audit,runLocalRegression(root))
  const output=JSON.stringify(report,null,2)+'\n'
  if(outputPath)writeFileSync(outputPath,output,{flag:'wx',mode:0o600})
  else process.stdout.write(output)
  if(report.review_only_readiness!=='ready_for_controlled_pilot_preparation')process.exitCode=2
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  try{main()}catch(err){console.error('Release audit held: '+err.message);process.exitCode=2}
}
