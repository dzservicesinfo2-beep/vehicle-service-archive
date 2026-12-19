import test from 'node:test'
import assert from 'node:assert/strict'
import {parseSupplierRevision,summarizeRevision,makeRevisionRequest,readRevisionOutcome} from '../src/lib/supplierImportRevision.js'
const root={source_sha256:'a'.repeat(64),source_system:'hubdoc',source_document_id:'test',supplier:'Synthetic',invoice_number:'1',lines:[{line_ref:'one',description:'Original'}]}
const corrected={...root,lines:[{line_ref:'one',description:'Corrected'}]}
const priorId='00000000-0000-4000-8000-000000000001',caseId='00000000-0000-4000-8000-000000000002',newId='00000000-0000-4000-8000-000000000003'
test('corrected invoice or single extraction batch accepted',()=>{assert.deepEqual(parseSupplierRevision(JSON.stringify(corrected),root),corrected);assert.deepEqual(parseSupplierRevision(JSON.stringify({schema_version:1,invoices:[corrected]}),root),corrected)})
test('multiple invoices and invalid JSON rejected',()=>{assert.throws(()=>parseSupplierRevision(JSON.stringify({schema_version:1,invoices:[corrected,root]}),root));assert.throws(()=>parseSupplierRevision('not JSON',root))})
test('same fingerprint and source required',()=>{assert.throws(()=>parseSupplierRevision(JSON.stringify({...corrected,source_sha256:'b'.repeat(64)}),root));assert.throws(()=>parseSupplierRevision(JSON.stringify({...corrected,source_document_id:'different'}),root))})
test('filename-only or unchanged extraction rejected',()=>{assert.throws(()=>parseSupplierRevision(JSON.stringify({...root,source_file_name:'renamed'}),root));assert.throws(()=>parseSupplierRevision(JSON.stringify(root),root))})
test('equivalent reordered object fields are not a change',()=>assert.throws(()=>parseSupplierRevision(JSON.stringify({...root,lines:[{description:'Original',line_ref:'one'}]}),root)))
test('revision difference summary',()=>assert.deepEqual(summarizeRevision(root,corrected),{invoiceFields:[],added:0,removed:0,changed:1}))
test('revision confirmation and evidence required',()=>{assert.throws(()=>makeRevisionRequest(priorId,caseId,corrected,'corrected test line','',true));assert.throws(()=>makeRevisionRequest(priorId,caseId,corrected,'corrected test line','test evidence',false));assert.equal(makeRevisionRequest(priorId,caseId,corrected,'corrected test line','test evidence',true).p_prior_stage_id,priorId)})
test('response checks prior, new revision and zero purchase writes',()=>{const r={status:'revised',prior_stage_id:priorId,stage_id:newId,revision_no:2,purchase_rows_written:0};assert.equal(readRevisionOutcome(priorId,r),true);assert.equal(readRevisionOutcome(priorId,{status:'review'}),false);assert.throws(()=>readRevisionOutcome(priorId,{...r,purchase_rows_written:1}));assert.throws(()=>readRevisionOutcome(priorId,{...r,stage_id:priorId}))})
