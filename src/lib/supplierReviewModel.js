
// Read-only reporting. Original invoice availability and part-line extraction are independent.
const text=v=>String(v??'').trim()
const norm=v=>text(v).toLowerCase().replace(/\s+/g,' ')
const registerKey=v=>text(v).toUpperCase().replace(/[^A-Z0-9]/g,'')
export const documentStatuses={
  awaiting_original:'Awaiting original',review:'Marked for review',extracted:'Parts rows posted',parsed:'Parsed',imported:'Imported',excluded:'Excluded'
}
export const candidateStatuses={
  review_candidate:'Single candidate — review',quantity_review:'Quantity differs — review',
  ambiguous:'Multiple possibilities',insufficient_evidence:'Insufficient evidence',
  no_candidate:'No candidate found',already_linked:'Existing link recorded'
}

export function documentMonth(value){
  const v=text(value)
  if(!/^\d{4}-\d{2}-\d{2}$/.test(v))return ''
  const d=new Date(v+'T00:00:00Z')
  return Number.isFinite(d.getTime())&&d.toISOString().slice(0,10)===v?v.slice(0,7):''
}
export function supplierOptions(docs){
  return [...new Set(docs.map(d=>text(d.supplier)).filter(Boolean))].sort((a,b)=>a.localeCompare(b))
}
export function monthOptions(docs){
  return [...new Set(docs.map(d=>documentMonth(d.invoice_date)).filter(Boolean))].sort().reverse()
}
export function documentSummary(docs){
  return {
    total:docs.length,attachmentReported:docs.filter(d=>d.has_attachment===true).length,
    missingAttachment:docs.filter(d=>d.has_attachment!==true).length,
    possibleDuplicates:docs.filter(d=>d.possible_duplicate===true).length,
    needsReconciliation:docs.filter(d=>d.needs_reconciliation===true).length,
    awaitingOriginal:docs.filter(d=>d.import_status==='awaiting_original').length,
    markedReview:docs.filter(d=>d.import_status==='review').length,
  }
}
export function filterSupplierDocuments(docs,filters={}){
  const q=norm(filters.search)
  return docs.filter(d=>{
    if(filters.supplier&&text(d.supplier)!==filters.supplier)return false
    if(filters.month==='unknown'&&documentMonth(d.invoice_date))return false
    if(filters.month&&filters.month!=='unknown'&&documentMonth(d.invoice_date)!==filters.month)return false
    if(filters.status==='possible_duplicate'&&d.possible_duplicate!==true)return false
    if(filters.status==='needs_reconciliation'&&d.needs_reconciliation!==true)return false
    if(filters.status==='no_attachment'&&d.has_attachment===true)return false
    if(filters.status==='awaiting_original'&&d.import_status!=='awaiting_original')return false
    if(filters.status==='review'&&d.import_status!=='review')return false
    if(q&&![d.invoice_number,d.supplier,d.original_reference].some(v=>norm(v).includes(q)))return false
    return true
  }).sort((a,b)=>text(b.invoice_date).localeCompare(text(a.invoice_date))||text(a.supplier).localeCompare(text(b.supplier))||text(a.invoice_number).localeCompare(text(b.invoice_number),undefined,{numeric:true})||text(a.xero_invoice_id).localeCompare(text(b.xero_invoice_id)))
}
export function candidateSummary(reviews,sales,existingMatches){
  const counts=Object.fromEntries(Object.keys(candidateStatuses).map(k=>[k,0]))
  for(const item of reviews){if(Object.hasOwn(counts,item.status))counts[item.status]++}
  const saleIds=new Set(sales.map(s=>s.id))
  const salesWithLink=new Set(existingMatches.filter(m=>saleIds.has(m.sale_id)).map(m=>m.sale_id)).size
  return {counts,salesWithLink,proposedPurchases:reviews.filter(r=>r.candidates.length>0).length}
}
export function filterCandidateReviews(reviews,purchases,filters={}){
  const byId=new Map(purchases.map(p=>[p.id,p]))
  const q=norm(filters.search),r=registerKey(filters.registration)
  return reviews.filter(review=>{
    const p=byId.get(review.purchase_id)
    if(!p)return false
    if(filters.status&&review.status!==filters.status)return false
    if(filters.supplier&&text(p.supplier)!==filters.supplier)return false
    if(r&&!registerKey(p.registration).includes(r))return false
    if(filters.registration&&!r)return false
    if(q&&![p.part_name,p.original_description,p.invoice_number,p.make,p.model,p.supplier].some(v=>norm(v).includes(q)))return false
    return true
  }).sort((a,b)=>{
    const priority={review_candidate:0,quantity_review:1,ambiguous:2,insufficient_evidence:3,no_candidate:4,already_linked:5}
    return (priority[a.status]??9)-(priority[b.status]??9)||text(byId.get(b.purchase_id)?.purchase_date).localeCompare(text(byId.get(a.purchase_id)?.purchase_date))||text(a.purchase_id).localeCompare(text(b.purchase_id))
  })
}
export function reviewPage(rows,requestedPage=1,pageSize=25){
  const size=Number.isInteger(pageSize)&&pageSize>0?Math.min(pageSize,100):25
  const pageCount=Math.max(1,Math.ceil(rows.length/size))
  const page=Math.min(pageCount,Math.max(1,Number.isInteger(requestedPage)?requestedPage:1))
  const start=(page-1)*size
  return {page,pageCount,rows:rows.slice(start,start+size),from:rows.length?start+1:0,to:Math.min(rows.length,start+size)}
}
