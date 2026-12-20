// Read-only register reporting. Counts are document records, not confirmed unique supplier invoices.
export const monitorStatuses={
  awaiting_extraction:'Awaiting extraction',
  awaiting_review:'Awaiting original review',
  approved:'Approved — awaiting posting',
  posted:'Posted — receipt matched',
  reconciliation:'Reconciliation required',
  legacy_review:'Existing purchase evidence — review',
  posted_review:'Posted — reconciliation required',
  excluded:'Excluded from parts import'
}
const attentionStatuses=new Set(['reconciliation','legacy_review','posted_review'])
const text=v=>String(v??'').trim()
const normalize=v=>text(v).toLowerCase()
const validMonth=v=>typeof v==='string'&&/^\d{4}-(0[1-9]|1[0-2])$/.test(v)
export const monitorMonth=row=>validMonth(row?.invoice_month)?row.invoice_month:'unknown'
export function dublinMonth(date=new Date()){
  const parts=new Intl.DateTimeFormat('en-IE',{timeZone:'Europe/Dublin',year:'numeric',month:'2-digit'}).formatToParts(date)
  return parts.find(x=>x.type==='year').value+'-'+parts.find(x=>x.type==='month').value
}
export function monthLabel(key){
  if(key==='unknown')return 'Date not recorded'
  if(!validMonth(key))return 'All months'
  return new Date(key+'-01T12:00:00Z').toLocaleDateString('en-IE',{month:'short',year:'numeric',timeZone:'UTC'})
}
export function monitoringMonths(rows,current=dublinMonth(),start='2026-05'){
  const observed=new Set(rows.map(monitorMonth))
  const valid=[...observed].filter(validMonth)
  const all=new Set(valid)
  if(validMonth(start)&&validMonth(current)&&start<=current){
    const [startY,startM]=start.split('-').map(Number),[endY,endM]=current.split('-').map(Number)
    const endIndex=endY*12+endM-1,beginIndex=Math.max(startY*12+startM-1,endIndex-239)
    for(let i=beginIndex;i<=endIndex;i++)all.add(String(Math.floor(i/12)).padStart(4,'0')+'-'+String(i%12+1).padStart(2,'0'))
  }
  if(validMonth(current))all.add(current)
  const months=[...all].sort((a,b)=>b.localeCompare(a))
  return observed.has('unknown')?[...months,'unknown']:months
}
export function monitorSummary(rows){
  const count=Object.fromEntries(Object.keys(monitorStatuses).map(k=>[k,0]))
  const result={total:rows.length,counts:count,needsAttention:0,receiptRecords:0,duplicateEvidence:0,incompleteIdentity:0,attachmentNotReported:0,lifecycleBlocked:0,openCases:0}
  for(const row of rows){
    if(Object.hasOwn(count,row.monitor_status))count[row.monitor_status]++
    else throw Error('Unknown monitor status. Refresh the dashboard.')
    if(attentionStatuses.has(row.monitor_status))result.needsAttention++
    if(row.receipt_stage_id)result.receiptRecords++
    if(row.possible_duplicate===true||Number(row.same_reference_records)>1)result.duplicateEvidence++
    if(row.register_identity_incomplete===true)result.incompleteIdentity++
    if(row.has_attachment===false)result.attachmentNotReported++
    if(row.source_lifecycle_blocked===true)result.lifecycleBlocked++
    result.openCases+=Number(row.open_case_count)||0
  }
  return result
}
export function monitorMonthly(rows,months){
  const groups=new Map(months.map(m=>[m,[]]))
  for(const row of rows){const key=monitorMonth(row);if(!groups.has(key))groups.set(key,[]);groups.get(key).push(row)}
  return [...groups].map(([month,items])=>({month,...monitorSummary(items),hasRecords:items.length>0})).sort((a,b)=>a.month==='unknown'?1:b.month==='unknown'?-1:b.month.localeCompare(a.month))
}
export function monitorSuppliers(rows){
  const groups=new Map()
  for(const row of rows){const supplier=text(row.supplier)||'Supplier not recorded';if(!groups.has(supplier))groups.set(supplier,[]);groups.get(supplier).push(row)}
  return [...groups].map(([supplier,items])=>({supplier,...monitorSummary(items)})).sort((a,b)=>b.total-a.total||a.supplier.localeCompare(b.supplier))
}
export function monitorFilter(rows,{month='',supplier='',status='',search=''}={}){
  const q=normalize(search)
  return rows.filter(row=>{
    if(month&&monitorMonth(row)!==month)return false
    if(supplier&&(text(row.supplier)||'Supplier not recorded')!==supplier)return false
    if(status==='attention'&&!attentionStatuses.has(row.monitor_status))return false
    if(status==='no_attachment'&&row.has_attachment!==false)return false
    if(status==='duplicate_evidence'&&!(row.possible_duplicate===true||Number(row.same_reference_records)>1))return false
    if(status==='lifecycle_blocked'&&row.source_lifecycle_blocked!==true)return false
    if(status==='incomplete_identity'&&row.register_identity_incomplete!==true)return false
    if(status&&!['attention','no_attachment','duplicate_evidence','incomplete_identity','lifecycle_blocked'].includes(status)&&row.monitor_status!==status)return false
    if(q&&![row.supplier,row.invoice_number,row.xero_invoice_id].some(v=>normalize(v).includes(q)))return false
    return true
  }).sort((a,b)=>text(b.invoice_date).localeCompare(text(a.invoice_date))||text(a.supplier).localeCompare(text(b.supplier))||text(a.invoice_number).localeCompare(text(b.invoice_number),undefined,{numeric:true})||text(a.xero_invoice_id).localeCompare(text(b.xero_invoice_id)))
}
export function verifyMonitorRows(rows,expected){
  if(!Array.isArray(rows)||!Number.isInteger(expected)||expected<0||rows.length!==expected||new Set(rows.map(r=>r.xero_invoice_id)).size!==expected||rows.some(r=>!r.xero_invoice_id||!Object.hasOwn(monitorStatuses,r.monitor_status)))throw Error('Incomplete or changed register snapshot. Refresh before using totals.')
  return rows
}
function csvCell(value, numeric=false){
  let s=value==null?'':String(value)
  if(!numeric&&/^[\s]*[=+\-@\t\r]/.test(s))s="'"+s
  return '"'+s.replaceAll('"','""')+'"'
}
export function monitorCsv(rows){
  const header=['Register ID','Supplier','Invoice number','Invoice date','Currency','Xero invoice total','Import status','Current revision','Receipt recorded','Receipt part rows','Open reconciliation cases','Duplicate evidence','Incomplete identity','Xero attachment reported','Xero status','Source lifecycle blocked']
  return [header.map(v=>csvCell(v)).join(','),...rows.map(r=>[
    csvCell(r.xero_invoice_id),csvCell(r.supplier),csvCell(r.invoice_number),csvCell(r.invoice_date),csvCell(r.currency),
    csvCell(r.invoice_total!=null&&Number.isFinite(Number(r.invoice_total))?r.invoice_total:'',true),csvCell(monitorStatuses[r.monitor_status]),
    csvCell(r.revision_no,true),csvCell(r.receipt_stage_id?'Yes':'No'),csvCell(r.receipt_purchase_rows,true),csvCell(r.open_case_count,true),
    csvCell(r.possible_duplicate||Number(r.same_reference_records)>1?'Yes':'No'),csvCell(r.register_identity_incomplete?'Yes':'No'),
    csvCell(r.has_attachment===true?'Yes':r.has_attachment===false?'Not reported':'Unknown'),csvCell(r.xero_status),csvCell(r.source_lifecycle_blocked===true?'Yes':r.source_lifecycle_blocked===false?'No':'Unknown')
  ].join(','))].join('\r\n')
}

