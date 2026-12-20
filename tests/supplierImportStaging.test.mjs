import test from 'node:test'
import assert from 'node:assert/strict'
import {prepareSupplierStaging,readStagingResponse,summarizeStaging} from '../src/lib/supplierImportStaging.js'
const entry=(i,status='validation_passed')=>({index:i,status,invoice:{source_sha256:i.toString(16).padStart(64,'0'),supplier:'Example',invoice_number:String(i)}})
const report=(...results)=>({results,batchIssues:[]})
test('only validated invoices are selected',()=>assert.deepEqual(prepareSupplierStaging(report(entry(1),entry(2,'review'),entry(3,'blocked'),entry(4,'non_parts'))).batches.flat().map(x=>x.index),[1]))
test('batch errors block all staging',()=>assert.equal(prepareSupplierStaging({...report(entry(1)),batchIssues:[{severity:'error'}]}).eligible,0))
test('count bounded',()=>assert.deepEqual(prepareSupplierStaging(report(...Array.from({length:101},(_,i)=>entry(i)))).batches.map(x=>x.length),[50,50,1]))
test('oversize blocked',()=>assert.equal(prepareSupplierStaging(report(entry(1)),{maxInvoiceBytes:10}).skipped.length,1))
test('bytes bounded',()=>assert.equal(prepareSupplierStaging(report(entry(1),entry(2)),{maxBytes:200}).batches.length,2))
const batch=[entry(1)]
const response={purchase_rows_written:0,results:[{source_sha256:entry(1).invoice.source_sha256,status:'staged',stage_id:'test'}]}
test('correct server outcome',()=>assert.equal(readStagingResponse(batch,response)[0].index,1))
test('row writing is unexpected',()=>assert.throws(()=>readStagingResponse(batch,{...response,purchase_rows_written:1})))
test('partial response rejected',()=>assert.throws(()=>readStagingResponse(batch,{...response,results:[]})))
test('mismatched hash rejected',()=>assert.throws(()=>readStagingResponse(batch,{...response,results:[{...response.results[0],source_sha256:'other'}]})))
test('unknown outcome rejected',()=>assert.throws(()=>readStagingResponse(batch,{...response,results:[{...response.results[0],status:'unknown'}]})))
test('missing stage ID rejected',()=>assert.throws(()=>readStagingResponse(batch,{...response,results:[{...response.results[0],stage_id:null}]})))
test('server review accepted',()=>assert.equal(readStagingResponse(batch,{...response,results:[{...response.results[0],status:'review',issues:[{code:'issue',message:'review'}]}]})[0].status,'review'))
test('counts preserve review/conflict',()=>assert.deepEqual(summarizeStaging([{status:'staged'},{status:'review'},{status:'conflict'},{status:'already_staged'}]),{staged:1,already_staged:1,review:1,conflict:1}))
