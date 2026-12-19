export const reconciliationCategories={
  invoice_identity:'Invoice details or totals',original_missing:'Original document missing',duplicate:'Possible duplicate',
  extraction:'Extracted line or classification',vehicle:'Vehicle or part identity',price_or_vat:'Quantity, price or VAT',
  credit_or_overhead:'Credit note or overhead',posted_correction:'Correction to posted invoice',other:'Other discrepancy'
}
export const resolutionBases={verified_no_change:'Reviewed — existing values are correct',source_reconciled:'Source reconciled — existing extraction is correct'}
const text=v=>typeof v==='string'?v.trim():''
const uuid=v=>typeof v==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(v)
export function makeReconciliationCase(form,requestId){
  const details=text(form?.details),reference=text(form?.reference),stageId=form?.stageId||null
  if(!uuid(requestId)||!uuid(form?.documentId)||(stageId&&!uuid(stageId))||!Object.hasOwn(reconciliationCategories,form?.category)||details.length<10||details.length>2000||reference.length>400)throw Error('Choose a supplier invoice and issue type, and explain the discrepancy (10–2,000 characters).')
  return {p_case_id:requestId,p_xero_invoice_id:form.documentId,p_stage_id:stageId,p_category:form.category,p_details:details,p_evidence_reference:reference||null}
}
export function makeReconciliationResolution(caseId,form){
  const details=text(form?.details),reference=text(form?.reference)
  if(!uuid(caseId)||!Object.hasOwn(resolutionBases,form?.basis)||details.length<10||details.length>2000||!reference||reference.length>400||form?.confirmed!==true)throw Error('Choose the resolution, record evidence, and confirm the case is resolved.')
  return {p_case_id:caseId,p_basis:form.basis,p_details:details,p_evidence_reference:reference,p_confirm:true}
}
export function readReconciliationOutcome(kind,caseId,result){
  const statuses=kind==='open'?['opened','already_recorded']:kind==='resolve'?['resolved','already_resolved']:[]
  if(statuses.includes(result?.status)&&uuid(result?.case_id)&&((kind==='open'&&result.status==='already_recorded')||result.case_id===caseId))return true
  if(['review','conflict'].includes(result?.status))return false
  throw Error('Unexpected reconciliation response. Refresh the queue before retrying.')
}
