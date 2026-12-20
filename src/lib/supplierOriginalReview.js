// Original files stay in the browser. SHA-256 comparison is evidence for a human review, not server-side document verification.
export const ORIGINAL_MAX_BYTES=40000000
export const ORIGINAL_REVIEW_CHECKS=['invoice_identity','all_lines','vehicle_and_prices']
const validHash=h=>typeof h==='string'&&/^[a-f0-9]{64}$/.test(h)
export async function inspectSupplierOriginal(file,expectedHash,cryptoProvider=globalThis.crypto){
  if(!file||!Number.isInteger(file.size)||file.size<1||file.size>ORIGINAL_MAX_BYTES||typeof file.name!=='string'||!file.name.trim()||file.name.length>400)throw Error('Select one original file, no larger than 40 MB.')
  if(!validHash(expectedHash))throw Error('The staged file fingerprint is invalid.')
  if(!cryptoProvider?.subtle?.digest)throw Error('Local file fingerprinting is unavailable in this browser.')
  const buffer=await file.arrayBuffer()
  if(buffer.byteLength!==file.size)throw Error('Could not read the entire file.')
  const digest=new Uint8Array(await cryptoProvider.subtle.digest('SHA-256',buffer))
  const sha256=[...digest].map(n=>n.toString(16).padStart(2,'0')).join('')
  return {sha256,matched:sha256===expectedHash,fileName:file.name,fileBytes:file.size}
}
export function readyForOriginalReview(evidence,checks){
  return evidence?.matched===true&&validHash(evidence.sha256)&&ORIGINAL_REVIEW_CHECKS.every(key=>checks?.[key]===true)
}
export function originalReviewPayload(stageId,evidence,checks){
  if(!stageId||!readyForOriginalReview(evidence,checks))throw Error('Original verification and all review checks are required.')
  return {p_stage_id:stageId,p_source_sha256:evidence.sha256,p_file_name:evidence.fileName,p_file_bytes:evidence.fileBytes,p_checks:Object.fromEntries(ORIGINAL_REVIEW_CHECKS.map(key=>[key,true]))}
}
export function readOriginalReviewOutcome(stageId,result){
  if(['approved','already_approved'].includes(result?.status)&&result.stage_id===stageId&&result.purchase_rows_written===0)return true
  if(result?.status==='review')return false
  throw Error('Unexpected original-review response.')
}
export function readPostingOutcome(stageId,result){
  if(['imported','already_imported'].includes(result?.status)&&result.stage_id===stageId&&Number.isInteger(result.purchase_row_count)&&result.purchase_row_count>=1&&result.purchase_row_count<=300&&result.purchase_rows_written===(result.status==='imported'?result.purchase_row_count:0))return true
  if(['review','locked'].includes(result?.status)&&result.purchase_rows_written===0)return false
  throw Error('Unexpected posting response.')
}
