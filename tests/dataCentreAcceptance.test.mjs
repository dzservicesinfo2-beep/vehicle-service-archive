import test from 'node:test'
import assert from 'node:assert/strict'
import {evaluateRelease,REQUIRED_CHECKS} from '../scripts/data_centre_acceptance.mjs'
const now=Date.parse('2026-12-19T23:19:00Z')
const fixture=()=>({
  schema_version:1,scope:'dz_services_data_centre',observed_at:'2026-12-19T23:19:00Z',
  checks:Object.fromEntries(REQUIRED_CHECKS.map(k=>[k,true])),
  counts:{register_rows:10,monitor_rows:10,monitor_distinct:10,labour_rows:12,sale_rows:14,purchase_rows:1,
    part_links:0,fixed_standards:0,stage_rows:0,original_reviews:0,posting_receipts:0,sync_runs:1,
    retrieval_attempts:1,disposable_schemas:0,authorised_accounts:2},
  monitor_statuses:{awaiting_extraction:6,reconciliation:3,legacy_review:1},
  approval:{decision:'approved_as_presented',task_count:8},
  pilot:{supplier:'Advanced Autoparts',month:'2026-10',eligible_records:6,attachments_reported:6,proposed_batch_size:5}
})
const regression={passed:true,javascript:{tests:80,passed:true},python:{tests:30,passed:true}}
const evaluate=(a=fixture(),r=regression)=>evaluateRelease(a,r,{now})
test('Passing database preflight prepares only a review pilot',()=>{
  const report=evaluate()
  assert.equal(report.review_only_readiness,'ready_for_controlled_pilot_preparation')
  assert.equal(report.production_posting,'locked')
  assert.equal(report.passed_database_checks,13)
  assert.equal(report.financial_rows_written,0)
  assert.equal(report.posting_gate_changed,false)
  assert.equal(report.genuine_original_acceptance,'not_started')
})
test('Every required database check fails closed if false or absent',()=>{
  for(const key of REQUIRED_CHECKS)for(const mode of ['false','absent']){
    const a=fixture()
    if(mode==='absent')delete a.checks[key];else a.checks[key]=false
    const report=evaluate(a)
    assert.equal(report.review_only_readiness,'hold_failed_preflight')
    assert.ok(report.failed_checks.includes(key))
  }
})
test('A false posting gate cannot be represented as locked',()=>{
  const a=fixture();a.checks.posting_gate_locked=false
  assert.equal(evaluate(a).production_posting,'gate_state_unverified_or_not_locked')
})
test('Register and distinct monitor mismatch held',()=>{
  const a=fixture();a.counts.monitor_distinct=9
  assert.ok(evaluate(a).failed_checks.includes('aggregate_monitor_counts'))
})
test('Status count discrepancy held',()=>{
  const a=fixture();a.monitor_statuses.reconciliation=9
  assert.ok(evaluate(a).failed_checks.includes('aggregate_monitor_counts'))
})
test('Additional authorised accounts or leftover schemas held',()=>{
  const a=fixture();a.counts.authorised_accounts=3;a.counts.disposable_schemas=1
  const report=evaluate(a)
  assert.ok(report.failed_checks.includes('aggregate_authorised_account_count'))
  assert.ok(report.failed_checks.includes('aggregate_disposable_schemas'))
})
test('Missing checklist approval held',()=>{
  const a=fixture();a.approval=null
  assert.ok(evaluate(a).failed_checks.includes('aggregate_checklist_record'))
})
test('Failed or missing regressions hold release',()=>{
  for(const r of [null,{...regression,passed:false},{...regression,python:{passed:true,tests:0}}])
    assert.ok(evaluate(fixture(),r).failed_checks.includes('local_regression'))
})
test('Malformed counts or wrong report type rejected',()=>{
  const a=fixture();a.counts.register_rows=-1
  assert.throws(()=>evaluate(a),/Incomplete/)
  assert.throws(()=>evaluate({}),/actual release_audit/)
})
test('Stale and future audit evidence rejected',()=>{
  for(const observed_at of ['2026-12-17T23:19:00Z','2026-12-20T23:19:00Z'])
    assert.throws(()=>evaluate({...fixture(),observed_at}),/stale or future/)
})
test('A pilot needs five reported attachments, never evidence of their contents',()=>{
  const a=fixture();a.pilot.attachments_reported=4
  assert.equal(evaluate(a).review_only_readiness,'hold_pilot_selection')
  a.pilot.attachments_reported=7
  assert.equal(evaluate(a).review_only_readiness,'hold_pilot_selection')
})
test('Existing review or receipt counts cannot substitute for current acceptance',()=>{
  const a=fixture();a.counts.original_reviews=1;a.counts.posting_receipts=1
  const report=evaluate(a)
  assert.equal(report.genuine_original_acceptance,'review_receipts_exist_unverified_for_this_release')
  assert.equal(report.production_posting,'locked')
  assert.ok(report.required_manual_acceptance.length>0)
})
