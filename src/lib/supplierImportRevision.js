// Browser-side preparation only. Every replacement is revalidated by the database.
export const revisionCaseCategories=new Set(['invoice_identity','extraction','vehicle','price_or_vat','credit_or_overhead','other'])
const LIMIT=240000
const validUuid=v=>typeof v==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(v)
const validHash=v=>typeof v==='string'&&/^[a-f0-9]{64}$/i.test(v)
const object=v=>!!v&&typeof v==='object'&&!Array.isArray(v)
const fields=['supplier','invoice_number','invoice_date','currency','document_kind','invoice_total_ex_vat','invoice_total_vat','invoice_total_inc_vat','lines']
const canonical=value=>Array.isArray(value)?value.map(canonical):object(value)?Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])):value
const equal=(a,b)=>JSON.stringify(canonical(a))===JSON.stringify(canonical(b))
export function parseSupplierRevision(text,prior){
  if(typeof text!=='string'||new TextEncoder().encode(text).length>LIMIT)throw Error('Choose a single corrected extraction JSON file under 240 KB.')
  let parsed
  try{parsed=JSON.parse(text.replace(/^\uFEFF/,''))}catch{throw Error('The corrected extraction file is not valid JSON.')}
  const invoice=Array.isArray(parsed?.invoices)?(parsed.schema_version===1&&parsed.invoices.length===1?parsed.invoices[0]:null):parsed
  if(!object(invoice)||!Array.isArray(invoice.lines)||!invoice.lines.length||invoice.lines.length>300||!invoice.lines.every(object))throw Error('Use exactly one structured invoice with 1–300 extracted lines.')
  if(!validHash(invoice.source_sha256)||!validHash(prior?.source_sha256)||invoice.source_sha256.toLowerCase()!==prior.source_sha256.toLowerCase()||invoice.source_system!==prior.source_system||invoice.source_document_id!==prior.source_document_id)throw Error('The corrected extraction must reference the same original fingerprint and source document.')
  if(fields.every(k=>equal(invoice[k],prior[k])))throw Error('No extracted invoice values have changed.')
  return invoice
}
export function summarizeRevision(prior,invoice){
  if(!prior||!invoice)return {invoiceFields:[],added:0,removed:0,changed:0}
  const before=new Map((prior.lines||[]).map(line=>[line.line_ref,line]))
  const after=new Map((invoice.lines||[]).map(line=>[line.line_ref,line]))
  return {invoiceFields:fields.filter(k=>k!=='lines'&&!equal(prior[k],invoice[k])),added:[...after.keys()].filter(k=>!before.has(k)).length,removed:[...before.keys()].filter(k=>!after.has(k)).length,changed:[...after.keys()].filter(k=>before.has(k)&&!equal(before.get(k),after.get(k))).length}
}
export function makeRevisionRequest(stageId,caseId,invoice,note,reference,confirmed){
  if(!validUuid(stageId)||!validUuid(caseId)||!object(invoice)||typeof note!=='string'||note.trim().length<10||note.trim().length>2000||typeof reference!=='string'||!reference.trim()||reference.trim().length>400||confirmed!==true)throw Error('Choose an open correction case, corrected extraction, explanation, evidence and confirmation.')
  return {p_prior_stage_id:stageId,p_case_id:caseId,p_invoice:invoice,p_note:note.trim(),p_evidence_reference:reference.trim()}
}
export function readRevisionOutcome(stageId,result){
  if(['revised','already_revised'].includes(result?.status)&&result.prior_stage_id===stageId&&validUuid(result.stage_id)&&result.stage_id!==stageId&&Number.isInteger(result.revision_no)&&result.revision_no>=2&&result.revision_no<=1000&&result.purchase_rows_written===0)return true
  if(['review','conflict'].includes(result?.status))return false
  throw Error('Unexpected correction response. Refresh revision history before retrying.')
}
