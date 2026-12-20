import test from 'node:test'
import assert from 'node:assert/strict'
import {makeReconciliationCase,makeReconciliationResolution,readReconciliationOutcome} from '../src/lib/supplierReconciliation.js'
const caseId='00000000-0000-4000-8000-000000000001',docId='00000000-0000-4000-8000-000000000002',stageId='00000000-0000-4000-8000-000000000003'
const form={documentId:docId,stageId,category:'extraction',details:'  Synthetic discrepancy  ',reference:''}
test('case payload retains document and stage, trims notes',()=>assert.deepEqual(makeReconciliationCase(form,caseId),{p_case_id:caseId,p_xero_invoice_id:docId,p_stage_id:stageId,p_category:'extraction',p_details:'Synthetic discrepancy',p_evidence_reference:null}))
test('register-only case is valid',()=>assert.equal(makeReconciliationCase({...form,stageId:null},caseId).p_stage_id,null))
test('unknown category, invalid id or blank note blocked',()=>{assert.throws(()=>makeReconciliationCase({...form,category:'not_allowed'},caseId));assert.throws(()=>makeReconciliationCase({...form,stageId:'invalid'},caseId));assert.throws(()=>makeReconciliationCase({...form,details:'short'},caseId))})
const resolution={basis:'verified_no_change',details:'Verified unchanged original',reference:'synthetic source',confirmed:true}
test('resolution requires evidence and explicit confirmation',()=>{assert.throws(()=>makeReconciliationResolution(caseId,{...resolution,reference:''}));assert.throws(()=>makeReconciliationResolution(caseId,{...resolution,confirmed:false}));assert.equal(makeReconciliationResolution(caseId,resolution).p_confirm,true)})
test('duplicate opening may return existing case id',()=>assert.equal(readReconciliationOutcome('open',caseId,{status:'already_recorded',case_id:docId}),true))
test('opening and closing require corresponding receipt',()=>{assert.equal(readReconciliationOutcome('open',caseId,{status:'opened',case_id:caseId}),true);assert.equal(readReconciliationOutcome('resolve',caseId,{status:'resolved',case_id:caseId}),true);assert.throws(()=>readReconciliationOutcome('resolve',caseId,{status:'resolved',case_id:docId}));assert.equal(readReconciliationOutcome('resolve',caseId,{status:'review'}),false)})
