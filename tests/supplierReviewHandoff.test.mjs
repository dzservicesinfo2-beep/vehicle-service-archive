import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {validateSupplierBatch,supplierExtractionExample} from '../src/lib/supplierImportValidation.js'
import {prepareSupplierStaging} from '../src/lib/supplierImportStaging.js'

const fixture=JSON.parse(execFileSync('python3',[fileURLToPath(new URL('./supplier_handoff_fixture.py',import.meta.url))],{encoding:'utf8'}))
const load=()=>structuredClone(fixture)
const run=({batch,documents})=>validateSupplierBatch(batch,documents,[])
const reject=f=>{const report=run(f);assert.ok(report.batchIssues.some(x=>x.code==='offline_handoff_inconsistent'));assert.equal(prepareSupplierStaging(report).eligible,0)}
test('real synthetic PDF handoff passes existing UI and staging preparation',()=>{
  const report=run(load())
  assert.equal(report.batchIssues.length,0)
  assert.equal(report.results[0].status,'validation_passed')
  assert.equal(report.handoff.partLines,1)
  assert.equal(report.handoff.invoices,1)
  const plan=prepareSupplierStaging(report)
  assert.equal(plan.eligible,1)
  assert.equal(plan.batches[0][0].invoice.lines[0].quantity,'2')
  assert.equal(plan.batches[0][0].invoice.lines[1].vat_rate,'13.5')
  assert.ok(!('review_handoff' in plan.batches[0][0].invoice))
})
test('unverified local metadata cannot assert server approval',()=>{
  for(const key of ['original_verified_on_server','financial_rows_written','source_coverage']){
    const f=load(),h=f.batch.review_handoff
    h[key]=key==='original_verified_on_server'?true:key==='financial_rows_written'?1:'verified'
    reject(f)
  }
})
test('part line provenance must correlate exactly to submitted extraction',()=>{
  for(const change of [h=>h.part_lines=[],h=>h.part_lines[0].line_ref='wrong',h=>h.part_lines[0].status='held_vehicle_conflict']){
    const f=load();change(f.batch.review_handoff.invoice_evidence[0]);reject(f)
  }
})
test('linked record still must exist and be eligible',()=>{
  for(const change of [d=>d.xero_status='DRAFT',d=>d.possible_duplicate=true,d=>d.needs_reconciliation=true,d=>d.import_status='extracted',d=>d.xero_invoice_id='00000000-0000-4000-8000-000000000092',d=>d.invoice_number='wrong']){
    const f=load();change(f.documents[0]);reject(f)
  }
})
test('changed original fingerprint, source ID or source system rejected',()=>{
  for(const change of [r=>r.source_sha256='0'.repeat(64),r=>r.source_document_id='wrong',r=>r.source_system='hubdoc']){
    const f=load();change(f.batch.invoices[0]);reject(f)
  }
})
test('invalid count, hash or snapshot time blocks handoff staging',()=>{
  for(const change of [h=>h.invoice_evidence=[],h=>h.invoice_evidence[0].review_packet_sha256='bad',h=>h.invoice_evidence[0].archive_generated_at='today']){
    const f=load();change(f.batch.review_handoff);reject(f)
  }
})
test('ordinary validation still rejects changed financial amounts',()=>{
  const f=load();f.batch.invoices[0].lines[0].quantity='3'
  const report=run(f)
  assert.equal(report.results[0].status,'blocked')
  assert.equal(prepareSupplierStaging(report).eligible,0)
})
test('register total mismatch stays blocked by existing validator',()=>{
  const f=load();f.documents[0].invoice_total=99
  const report=run(f)
  assert.equal(report.results[0].status,'review')
  assert.equal(prepareSupplierStaging(report).eligible,0)
})
test('legacy extraction input remains separately validated',()=>{
  const report=validateSupplierBatch(structuredClone(supplierExtractionExample),[],[])
  assert.equal(report.handoff,undefined)
  assert.equal(report.results[0].status,'review')
})
