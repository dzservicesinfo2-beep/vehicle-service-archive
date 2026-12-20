// Original PDF -> structured extraction -> existing validation, synthetic data only.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { validateSupplierBatch, supplierValidationSummary } from '../src/lib/supplierImportValidation.js'

const root=resolve(dirname(fileURLToPath(import.meta.url)),'..')
const temp=mkdtempSync(join(tmpdir(),'dz-extraction-bridge-'))
try {
  const result=spawnSync('python3',['-c',`import os,sys
from pathlib import Path
sys.path.insert(0,'tests')
from test_supplier_invoice_extract import digital_pdf,ex
root=Path(os.environ['DZ_TEST_DIR'])
digital_pdf(root/'invoice.pdf')
r=ex.extract_batch(root/'invoice.pdf',root/'output',use_ocr=False)
assert r['summary']['structured_candidates']==1
`],{cwd:root,encoding:'utf8',env:{...process.env,DZ_TEST_DIR:temp}})
  assert.equal(result.status,0,result.stderr||result.error?.message)
  const manifest=JSON.parse(readFileSync(join(temp,'output','manifest.json'),'utf8'))
  assert.equal(manifest.completed,true)
  const batch=JSON.parse(readFileSync(join(temp,'output',manifest.candidate_batches[0].file),'utf8'))
  const metadata=[{xero_invoice_id:'test',supplier:'Example supplier',invoice_number:'TEST-001',invoice_date:'2026-07-20',currency:'EUR',invoice_total:147.60,possible_duplicate:false,needs_reconciliation:false}]
  const report=validateSupplierBatch(batch,metadata,[])
  assert.equal(report.results[0].status,'validation_passed')
  assert.equal(report.results[0].partLines,1)
  assert.equal(report.results[0].nonPartLines,1)
  console.log('Synthetic original PDF -> existing validation:', JSON.stringify(supplierValidationSummary(report)))
} finally {
  rmSync(temp,{recursive:true,force:true})
}
