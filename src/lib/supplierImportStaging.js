// Client-side safety and batching for the server-validated supplier staging queue.
const bytes=value=>new TextEncoder().encode(JSON.stringify(value)).length
const validStatus=new Set(['staged','already_staged','review','conflict'])
const hash=value=>String(value?.source_sha256||'').toLowerCase()
export function prepareSupplierStaging(report,{maxCount=50,maxBytes=800000,maxInvoiceBytes=240000}={}){
  const batches=[],skipped=[]
  if(!report||report.batchIssues?.some(x=>x.severity!=='info'))return {batches,skipped,eligible:0}
  let batch=[],size=2,eligible=0
  for(const entry of report.results||[]){
    if(entry.status!=='validation_passed')continue
    const invoice=entry.invoice
    const length=bytes(invoice)
    if(length>maxInvoiceBytes||length+2>maxBytes){
      skipped.push({index:entry.index,status:'review',issues:[{code:'payload_size',message:'Extracted invoice is too large for controlled staging.'}]});continue
    }
    if(batch.length&&(batch.length>=maxCount||size+length+1>maxBytes)){batches.push(batch);batch=[];size=2}
    batch.push(entry);size+=length+(batch.length>1?1:0);eligible++
  }
  if(batch.length)batches.push(batch)
  return {batches,skipped,eligible}
}
export function readStagingResponse(batch,response){
  if(response?.purchase_rows_written!==0||!Array.isArray(response.results)||response.results.length!==batch.length)throw Error('Unexpected staging response; refresh the queue before retrying.')
  return response.results.map((item,i)=>{
    const entry=batch[i]
    if(!item||!validStatus.has(item.status)||item.source_sha256!==hash(entry.invoice)||(['staged','already_staged'].includes(item.status)&&!item.stage_id))throw Error('Unexpected staging outcome; refresh the queue before retrying.')
    return {...item,index:entry.index,supplier:entry.invoice.supplier,invoice_number:entry.invoice.invoice_number,issues:Array.isArray(item.issues)?item.issues:[]}
  })
}
export function summarizeStaging(outcomes){
  return outcomes.reduce((counts,row)=>({...counts,[row.status]:(counts[row.status]||0)+1}),{staged:0,already_staged:0,review:0,conflict:0})
}
