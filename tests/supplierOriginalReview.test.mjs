import test from 'node:test'
import assert from 'node:assert/strict'
import {webcrypto} from 'node:crypto'
import {inspectSupplierOriginal,readyForOriginalReview,originalReviewPayload,readOriginalReviewOutcome,readPostingOutcome,ORIGINAL_REVIEW_CHECKS} from '../src/lib/supplierOriginalReview.js'
const file=new File(['abc'],'synthetic.pdf')
const hash='ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
const all=Object.fromEntries(ORIGINAL_REVIEW_CHECKS.map(k=>[k,true]))
test('original fingerprint matches known SHA-256',async()=>assert.equal((await inspectSupplierOriginal(file,hash,webcrypto)).matched,true))
test('different original does not match',async()=>assert.equal((await inspectSupplierOriginal(file,'0'.repeat(64),webcrypto)).matched,false))
test('invalid file and fingerprint fail closed',async()=>{await assert.rejects(inspectSupplierOriginal(new File([],'empty'),hash,webcrypto));await assert.rejects(inspectSupplierOriginal(file,'invalid',webcrypto));await assert.rejects(inspectSupplierOriginal(file,hash,{}))})
test('over-limit file rejected before reading',async()=>assert.rejects(inspectSupplierOriginal({name:'large.pdf',size:40000001,arrayBuffer(){throw Error('should not read')}},hash,webcrypto),/40 MB/))
test('all attestation checks required',async()=>{const evidence=await inspectSupplierOriginal(file,hash,webcrypto);assert.equal(readyForOriginalReview(evidence,all),true);assert.equal(readyForOriginalReview(evidence,{...all,all_lines:false}),false);assert.equal(readyForOriginalReview({...evidence,matched:false},all),false);assert.throws(()=>originalReviewPayload('stage',evidence,{}));assert.deepEqual(originalReviewPayload('stage',evidence,all).p_checks,all)})
test('review does not post purchase rows',()=>{assert.equal(readOriginalReviewOutcome('stage',{status:'approved',stage_id:'stage',purchase_rows_written:0}),true);assert.equal(readOriginalReviewOutcome('stage',{status:'review'}),false);assert.throws(()=>readOriginalReviewOutcome('stage',{status:'approved',stage_id:'stage',purchase_rows_written:1}))})
test('posting response must match stage and rows',()=>{assert.equal(readPostingOutcome('stage',{status:'imported',stage_id:'stage',purchase_row_count:2,purchase_rows_written:2}),true);assert.equal(readPostingOutcome('stage',{status:'already_imported',stage_id:'stage',purchase_row_count:2,purchase_rows_written:0}),true);assert.equal(readPostingOutcome('stage',{status:'locked',purchase_rows_written:0}),false);assert.throws(()=>readPostingOutcome('stage',{status:'imported',stage_id:'other',purchase_row_count:2,purchase_rows_written:2}));assert.throws(()=>readPostingOutcome('stage',{status:'imported',stage_id:'stage',purchase_row_count:2,purchase_rows_written:1}))})
