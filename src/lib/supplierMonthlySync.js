// Read-only Xero metadata comparison. A source response is never a posting authorization.
export const syncStatuses = Object.freeze({ new_record:'New register candidate', changed:'Changed metadata', unchanged:'Already in register', not_returned:'Not returned by this pull' })
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ISO=/^\d{4}-\d{2}-\d{2}$/
const STATES=new Set(['DRAFT','SUBMITTED','AUTHORISED','PAID','DELETED','VOIDED'])
const FIELDS=['supplier','invoice_number','invoice_date','currency','invoice_total','xero_status','has_attachment']
const text=(v,max=400)=>typeof v==='string'&&v.trim()&&v.length<=max?v.trim():null
const norm=v=>(v||'').trim().toLowerCase().replace(/\s+/g,' ')
const validDay=v=>typeof v==='string'&&ISO.test(v)&&!Number.isNaN(Date.parse(v+'T00:00:00Z'))&&new Date(v+'T00:00:00Z').toISOString().slice(0,10)===v
const asDay=v=>validDay(v)?v:typeof v==='string'&&/^\d{4}-\d{2}-\d{2}T00:00:00(?:\.0+)?(?:Z|\+00:00)?$/.test(v)&&validDay(v.slice(0,10))?v.slice(0,10):null
const monthLast=m=>{if(!/^20\d\d-(0[1-9]|1[0-2])$/.test(m))throw Error('Choose a valid invoice month.');const [y,n]=m.split('-').map(Number);return new Date(Date.UTC(y,n,0)).toISOString().slice(0,10)}
function total(v){ // Compare canonical amounts without silently rounding.
  if(typeof v!=='number'&&typeof v!=='string')return null
  const s=String(v);if(!/^-?\d{1,12}(?:\.\d{1,2})?$/.test(s))return null
  const [whole,fraction='']=s.split('.');const neg=whole.startsWith('-');const n=BigInt(whole.replace('-',''))*100n+BigInt(fraction.padEnd(2,'0'))
  return (neg&&n!==0n?'-':'')+(n/100n).toString()+'.'+(n%100n).toString().padStart(2,'0')
}
function normalize(r){
  return {xero_invoice_id:typeof r.xero_invoice_id==='string'&&UUID.test(r.xero_invoice_id)?r.xero_invoice_id.toLowerCase():null,
    supplier:text(r.supplier,250),invoice_number:text(r.invoice_number,180),invoice_date:asDay(r.invoice_date),
    currency:typeof r.currency==='string'&&/^[A-Z]{3}$/.test(r.currency)?r.currency:null,invoice_total:total(r.invoice_total),
    xero_status:typeof r.xero_status==='string'&&STATES.has(r.xero_status)?r.xero_status:null,
    has_attachment:typeof r.has_attachment==='boolean'?r.has_attachment:null}
}
function index(rows,label){const map=new Map();for(const row of rows){const val=normalize(row);if(!val.xero_invoice_id||map.has(val.xero_invoice_id))throw Error(label+' has an invalid or repeated Xero invoice ID.');map.set(val.xero_invoice_id,val)}return map}
const ref=r=>r.supplier&&r.invoice_number?JSON.stringify([norm(r.supplier),norm(r.invoice_number)]):null
const metadataIssues=r=>[...FIELDS.filter(k=>r[k]===null).map(k=>'Missing or invalid '+k.replaceAll('_',' ')),...(r.invoice_total!==null&&r.invoice_total.startsWith('-')?['Negative total — review separately']:[]),...(['DELETED','VOIDED'].includes(r.xero_status)?['Deleted or voided in Xero — do not import']:[]),...(['DRAFT','SUBMITTED'].includes(r.xero_status)?['Not authorised in Xero']:[]),...(r.has_attachment===false?['No attachment reported — original still unverified']:[])]
export function parseWindsorSupplierPull(response,{accountId,month,through}){
  const last=monthLast(month),first=month+'-01'
  if(!validDay(through)||through<first||through>last)throw Error('Pull end date must be within the selected month.')
  if(typeof accountId!=='string'||!UUID.test(accountId))throw Error('A configured Xero organisation ID is required.')
  if(!response||response.status!=='done'||!Array.isArray(response.data)||!Number.isInteger(response.total_rows)||response.total_rows!==response.data.length||response.data.length>10000)throw Error('Source pull is incomplete or returned an unexpected row count.')
  if(response.non_additive_fields&&response.non_additive_fields.includes('invoices__total'))throw Error('Invoice totals need a non-aggregated source response.')
  const rows=response.data.map(r=>{
    if(!r||r.account_id!==accountId||r.invoices__type!=='ACCPAY')throw Error('Unexpected organisation or non-supplier invoice in source pull.')
    const date=asDay(r.invoices__datestring)
    if(!date||date<first||date>through)throw Error('A returned invoice date is invalid or outside the requested period.')
    if(typeof r.data_fetched_at!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|\+00:00)?$/.test(r.data_fetched_at)||!Number.isFinite(Date.parse(r.data_fetched_at.endsWith('Z')||r.data_fetched_at.endsWith('+00:00')?r.data_fetched_at:r.data_fetched_at+'Z')))throw Error('Missing or invalid source fetch timestamp; request individual source rows.')
    return {xero_invoice_id:r.invoices__invoiceid,supplier:r.invoices__contact?.Name,invoice_number:r.invoices__invoicenumber,invoice_date:date,currency:r.invoices__currencycode,invoice_total:r.invoices__total,xero_status:r.invoices__status,has_attachment:r.invoices__hasattachments}
  })
  return {accountId,month,first,through,rows:[...index(rows,'Source pull').values()],reportedCount:response.total_rows,sourceCoverage:'unverified',fetchTimes:[...new Set(response.data.map(r=>r.data_fetched_at))].sort()}
}
export function planSupplierMonthlySync(pull,register,expectedRegisterCount){
  if(!Array.isArray(register)||!Number.isInteger(expectedRegisterCount)||expectedRegisterCount!==register.length)throw Error('Register snapshot is incomplete.')
  const existing=index(register,'Register'),incoming=index(pull.rows,'Source pull'),refs=new Map()
  // Use both snapshots; a corrected reference must not hide an older register reference.
  for(const row of [...existing.values(),...incoming.values()]){const k=ref(row);if(k){if(!refs.has(k))refs.set(k,new Set());refs.get(k).add(row.xero_invoice_id)}}
  const records=[]
  for(const current of incoming.values()){
    const prior=existing.get(current.xero_invoice_id)||null
    const changes=prior?FIELDS.filter(k=>current[k]!==prior[k]).map(field=>({field,before:prior[field],after:current[field]})):[]
    const issues=metadataIssues(current)
    if(ref(current)&&refs.get(ref(current)).size>1)issues.push('Repeated supplier reference — compare original documents')
    records.push({id:current.xero_invoice_id,status:!prior?'new_record':changes.length?'changed':'unchanged',current,prior,changes,issues})
  }
  for(const prior of existing.values())if(prior.invoice_date>=pull.first&&prior.invoice_date<=pull.through&&!incoming.has(prior.xero_invoice_id))records.push({id:prior.xero_invoice_id,status:'not_returned',current:null,prior,changes:[],issues:['Source coverage is unverified — do not delete or exclude this record']})
  records.sort((a,b)=>a.id.localeCompare(b.id))
  const counts=Object.fromEntries(Object.keys(syncStatuses).map(k=>[k,records.filter(r=>r.status===k).length]))
  const statusCounts={};for(const row of incoming.values()){const s=row.xero_status||'UNKNOWN';statusCounts[s]=(statusCounts[s]||0)+1}
  return {schemaVersion:1,month:pull.month,first:pull.first,through:pull.through,sourceCoverage:'unverified',sourceRows:incoming.size,registerRows:existing.size,counts,statusCounts,fetchTimes:pull.fetchTimes,records,withIssues:records.filter(r=>r.issues.length).length,canApply:false}
}

// Only the already-normalised minimal source metadata is submitted to the audit RPC.
export function syncRunPayload(pull){
  if(!pull||pull.sourceCoverage!=='unverified'||!Array.isArray(pull.rows)||pull.reportedCount!==pull.rows.length||!Array.isArray(pull.fetchTimes))throw Error('A valid source comparison is required.')
  return {p_account:pull.accountId,p_first:pull.first,p_through:pull.through,p_count:pull.reportedCount,p_times:pull.fetchTimes,p_rows:[...index(pull.rows,'Source pull').values()]}
}
export function verifySyncRunReceipt(receipt,pull){
  if(!receipt||!['recorded','already_recorded'].includes(receipt.status)||!UUID.test(receipt.run_id||'')||receipt.source_coverage!=='unverified'||receipt.purchase_rows_written!==0||receipt.source_count!==pull.reportedCount||!Number.isInteger(receipt.register_count)||receipt.register_count<0||!receipt.counts||typeof receipt.counts!=='object'||Array.isArray(receipt.counts)||Object.entries(receipt.counts).some(([k,v])=>!Object.hasOwn(syncStatuses,k)||!Number.isInteger(v)||v<0))throw Error('Audit receipt could not be verified. Reload history before retrying.')
  const c=receipt.counts;if((c.new_record||0)+(c.changed||0)+(c.unchanged||0)!==receipt.source_count||(c.not_returned||0)>receipt.register_count)throw Error('Audit receipt counts did not reconcile.')
  return receipt
}
