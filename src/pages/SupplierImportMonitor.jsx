import { useEffect, useMemo, useState } from 'react'
import { supabase } from '../lib/supabase'
import { monitorStatuses, monitoringMonths, monthLabel, monitorSummary, monitorMonthly, monitorSuppliers, monitorFilter, verifyMonitorRows, monitorCsv, dublinMonth } from '../lib/supplierImportMonitor'

const PAGE=25, BATCH=250
const FIELDS='xero_invoice_id,supplier,invoice_number,invoice_date,invoice_month,currency,invoice_total,import_status,has_attachment,possible_duplicate,needs_reconciliation,last_checked_at,same_reference_records,current_stage_id,revision_no,staged_at,original_reviewed_at,receipt_stage_id,receipt_posted_at,receipt_purchase_rows,verified_stage_purchase_rows,linked_purchase_rows,reference_purchase_rows,xero_source_rows,open_case_count,register_identity_incomplete,current_stage_metadata_conflict,receipt_integrity_conflict,monitor_status,xero_status,source_lifecycle_blocked'
const shown=v=>v==null||String(v).trim()===''?'Not recorded':String(v)
const cellStyle={padding:'9px 10px',borderBottom:'1px solid rgba(127,127,127,.23)',textAlign:'right',whiteSpace:'nowrap'}
const leftCell={...cellStyle,textAlign:'left'}
function Field({label,value}){return <div><small>{label}</small><strong>{shown(value)}</strong></div>}
function money(row){return row.invoice_total==null?'Not recorded':Number.isFinite(Number(row.invoice_total))?Number(row.invoice_total).toFixed(2)+' '+shown(row.currency):shown(row.invoice_total)+' '+shown(row.currency)}
async function fetchMonitor(){
  const rows=[]
  let expected=null
  for(let offset=0;;offset+=BATCH){
    const {data,error,count}=await supabase.from('data_centre_supplier_import_monitor').select(FIELDS,{count:'exact'}).order('xero_invoice_id',{ascending:true}).range(offset,offset+BATCH-1)
    if(error||!Array.isArray(data)||!Number.isInteger(count)||count<0)throw Error('Monitoring view unavailable.')
    if(expected===null)expected=count
    if(count!==expected||data.length>BATCH)throw Error('Register changed while loading. Refresh.')
    rows.push(...data)
    if(rows.length>=expected||data.length<BATCH)break
  }
  return verifyMonitorRows(rows,expected)
}
function SummaryCells({entry}){
  return <><td style={cellStyle}>{entry.total}</td><td style={cellStyle}>{entry.counts.awaiting_extraction}</td><td style={cellStyle}>{entry.counts.awaiting_review}</td><td style={cellStyle}>{entry.counts.approved}</td><td style={cellStyle}>{entry.counts.posted}</td><td style={cellStyle}>{entry.needsAttention}</td><td style={cellStyle}>{entry.counts.excluded}</td></>
}
function OverviewTable({entries,kind,selected,onSelect}){
  const first=kind==='month'?'Month':'Supplier'
  return <div style={{overflowX:'auto',maxWidth:'100%'}}><table style={{borderCollapse:'collapse',width:'100%',minWidth:710}}><thead><tr>{[first,'Register records','Awaiting extraction','Original review','Approved','Posted','Needs attention','Excluded'].map((h,i)=><th key={h} scope="col" style={{...(i?cellStyle:leftCell),whiteSpace:'normal',fontSize:12}}>{h}</th>)}</tr></thead><tbody>
    {entries.map(entry=>{
      const key=kind==='month'?entry.month:entry.supplier
      return <tr key={key} style={selected===key?{background:'rgba(75,130,200,.12)'}:{}}><th scope="row" style={leftCell}><button type="button" aria-pressed={selected===key} onClick={()=>onSelect(key)}>{kind==='month'?monthLabel(key):key}</button></th>{entry.total?<SummaryCells entry={entry}/>:<td colSpan={7} style={{...leftCell,fontStyle:'italic'}}>No register records loaded for this month</td>}</tr>
    })}
  </tbody></table></div>
}
function RegisterCard({row,onReport,onQueue}){
  const flags=[
    row.source_lifecycle_blocked?'Xero lifecycle not eligible for controlled import: '+shown(row.xero_status):null,
    row.possible_duplicate||Number(row.same_reference_records)>1?'Possible duplicate or repeated supplier reference':null,
    row.register_identity_incomplete?'Incomplete register identity (invoice reference, date, supplier or amount)':null,
    row.needs_reconciliation?'Register requires reconciliation':null,
    row.current_stage_metadata_conflict?'Current extraction conflicts with register values':null,
    row.receipt_integrity_conflict?'Posting receipt and linked row evidence do not match':null,
    Number(row.open_case_count)>0?row.open_case_count+' open reconciliation case(s)':null,
    row.monitor_status==='legacy_review'?'Existing purchase/reference evidence is not a confirmed posting receipt':null,
    row.has_attachment===false?'No attachment reported by Xero — original availability not established':null
  ].filter(Boolean)
  return <article className="dc-card">
    <div className="dc-card-heading"><div><h2>{shown(row.supplier)} · {shown(row.invoice_number)}</h2><p>{shown(row.invoice_date)}</p></div><strong>{monitorStatuses[row.monitor_status]}</strong></div>
    <div className="dc-values"><Field label="Xero total" value={money(row)}/><Field label="Xero status" value={row.xero_status}/><Field label="Revision" value={row.revision_no}/><Field label="Original review recorded" value={row.original_reviewed_at?'Yes':'No'}/><Field label="Posting receipt" value={row.receipt_stage_id?'Recorded':'Not recorded'}/>{row.receipt_stage_id&&<Field label="Receipt part rows" value={row.receipt_purchase_rows}/>}</div>
    {flags.length>0&&<ul>{flags.map(flag=><li key={flag}>{flag}</li>)}</ul>}
    <div className="dc-toolbar"><button type="button" onClick={()=>onReport(row.xero_invoice_id,row.current_stage_id||null)}>Record discrepancy</button>{row.current_stage_id&&<button type="button" onClick={onQueue}>Import queue</button>}</div>
  </article>
}
function downloadCsv(rows){
  const url=URL.createObjectURL(new Blob(['\uFEFF',monitorCsv(rows)],{type:'text/csv;charset=utf-8'}))
  try{
    const anchor=document.createElement('a');anchor.href=url;anchor.download='DZ_Services_Supplier_Import_Monitor.csv';document.body.appendChild(anchor);try{anchor.click()}finally{anchor.remove()}
  }finally{setTimeout(()=>URL.revokeObjectURL(url),1000)}
}
export default function SupplierImportMonitor({refreshKey,onReport=()=>{},onQueue=()=>{}}){
  const [refresh,setRefresh]=useState(0),[result,setResult]=useState({key:'',state:'loading',rows:[],gate:null})
  const [month,setMonth]=useState(''),[supplier,setSupplier]=useState(''),[status,setStatus]=useState(''),[search,setSearch]=useState(''),[page,setPage]=useState(1),[message,setMessage]=useState('')
  const key=JSON.stringify([refreshKey,refresh]),loaded=result.key===key,state=loaded?result.state:'loading',rows=loaded&&state==='ready'?result.rows:[]
  const current=dublinMonth()
  useEffect(()=>{
    let cancelled=false
    async function read(){
      try{
        const [data,gate]=await Promise.all([fetchMonitor(),supabase.rpc('data_centre_supplier_import_posting_status')])
        if(gate.error||typeof gate.data!=='boolean')throw Error('Data Centre access or posting status could not be verified.')
        if(!cancelled)setResult({key,state:'ready',rows:data,gate:gate.data,loadedAt:new Date().toISOString()})
      }catch{if(!cancelled)setResult({key,state:'error',rows:[],gate:null})}
    }
    read();return()=>{cancelled=true}
  },[key])
  const months=useMemo(()=>monitoringMonths(rows,current),[rows,current])
  const supplierOptions=useMemo(()=>monitorSuppliers(rows).map(r=>r.supplier).sort((a,b)=>a.localeCompare(b)),[rows])
  const monthSource=useMemo(()=>monitorFilter(rows,{supplier}),[rows,supplier])
  const scoped=useMemo(()=>monitorFilter(rows,{month,supplier}),[rows,month,supplier])
  const summary=useMemo(()=>monitorSummary(scoped),[scoped])
  const monthly=useMemo(()=>monitorMonthly(monthSource,months),[monthSource,months])
  const supplierSummary=useMemo(()=>monitorSuppliers(monitorFilter(rows,{month})),[rows,month])
  const visible=useMemo(()=>monitorFilter(scoped,{status,search}),[scoped,status,search])
  const pages=Math.max(1,Math.ceil(visible.length/PAGE)),pageNow=Math.min(page,pages),pageRows=visible.slice((pageNow-1)*PAGE,pageNow*PAGE)
  function changeMonth(v){setMonth(v);setPage(1);setMessage('')}
  function changeSupplier(v){setSupplier(v);setPage(1);setMessage('')}
  function reset(){setMonth('');setSupplier('');setStatus('');setSearch('');setPage(1);setMessage('')}
  function exportRows(){try{downloadCsv(visible);setMessage('Filtered register export requested.')}catch{setMessage('Unable to prepare CSV.')}}
  return <div className="dc-card">
    <div className="dc-card-heading"><div><h2>Monthly supplier import monitor</h2><p>Document coverage, review and posting progress from the supplier register.</p></div><div className="dc-toolbar"><button type="button" onClick={()=>{setRefresh(n=>n+1);setPage(1);setMessage('')}}>Refresh monitor</button></div></div>
    {state==='loading'?<p role="status">Loading full supplier register…</p>:state==='error'?<p role="alert">Could not load a complete, verified register snapshot. Refresh before relying on counts.</p>:<>
      <p className="dc-footnote">Register records are not confirmed unique supplier invoices. No Hubdoc completeness check has been performed. Months without register rows do not mean there were no invoices.</p>
      <p><strong>{result.gate?'Final posting enabled':'Final posting locked'}</strong> · Snapshot {new Date(result.loadedAt).toLocaleString('en-IE')}</p>
      <div className="dc-filters"><label>Invoice month<select value={month} onChange={e=>changeMonth(e.target.value)}><option value="">All months</option>{months.map(m=><option key={m} value={m}>{monthLabel(m)}</option>)}</select></label><label>Supplier<select value={supplier} onChange={e=>changeSupplier(e.target.value)}><option value="">All suppliers</option>{supplierOptions.map(s=><option key={s} value={s}>{s}</option>)}</select></label></div>
      <div className="dc-toolbar"><button type="button" onClick={reset}>Clear filters</button><span>{monthLabel(month)} · {supplier||'All suppliers'}</span></div>
      <div className="dc-values">
        <Field label="Register records" value={summary.total}/><Field label="Awaiting extraction" value={summary.counts.awaiting_extraction}/><Field label="Awaiting original review" value={summary.counts.awaiting_review}/><Field label="Approved, awaiting posting" value={summary.counts.approved}/><Field label="Posted, receipt matched" value={summary.counts.posted}/><Field label="Needs attention" value={summary.needsAttention}/><Field label="Excluded from parts import" value={summary.counts.excluded}/>
      </div>
      <div className="dc-record">
        <strong>Evidence indicators</strong>
        <div className="dc-values"><Field label="Posting receipts recorded" value={summary.receiptRecords}/><Field label="Possible duplicate / repeated reference" value={summary.duplicateEvidence}/><Field label="Incomplete invoice identity" value={summary.incompleteIdentity}/><Field label="Xero attachment not reported" value={summary.attachmentNotReported}/><Field label="Open reconciliation cases" value={summary.openCases}/><Field label="Blocked by Xero status" value={summary.lifecycleBlocked}/></div>
        <p className="dc-footnote">Indicators can overlap. “Needs attention” includes disputed, legacy purchase evidence, and posted-with-discrepancy records. A receipt can exist for a record needing attention.</p>
      </div>
      <h2>Monthly coverage</h2><p className="dc-footnote">Select a month to filter the summary and invoice list. The table shows months since May 2026 for the chosen supplier.</p>
      <OverviewTable entries={monthly} kind="month" selected={month} onSelect={m=>changeMonth(month===m?'':m)}/>
      <details className="dc-record"><summary>Supplier breakdown ({supplierSummary.length})</summary><p className="dc-footnote">Select a supplier to filter the summary. Breakdown uses the selected invoice month.</p><OverviewTable entries={supplierSummary} kind="supplier" selected={supplier} onSelect={s=>changeSupplier(supplier===s?'':s)}/></details>
      <h2>Register detail</h2>
      <div className="dc-filters"><label>Status or evidence<select value={status} onChange={e=>{setStatus(e.target.value);setPage(1)}}><option value="">All</option><option value="attention">Needs attention</option><option value="duplicate_evidence">Possible duplicate / repeated reference</option><option value="incomplete_identity">Incomplete invoice identity</option><option value="no_attachment">Xero attachment not reported</option><option value="lifecycle_blocked">Blocked by Xero status</option>{Object.entries(monitorStatuses).map(([v,label])=><option key={v} value={v}>{label}</option>)}</select></label><label>Search supplier or reference<input value={search} maxLength={160} onChange={e=>{setSearch(e.target.value);setPage(1)}} placeholder="Supplier or invoice number"/></label></div>
      <div className="dc-toolbar"><button type="button" disabled={!visible.length} onClick={exportRows}>Export filtered records (CSV)</button><button type="button" disabled={pageNow<=1} onClick={()=>setPage(pageNow-1)}>Previous</button><button type="button" disabled={pageNow>=pages} onClick={()=>setPage(pageNow+1)}>Next</button><span>{visible.length?((pageNow-1)*PAGE+1)+'–'+Math.min(pageNow*PAGE,visible.length):'0'} of {visible.length}</span></div>
      {message&&<p role="status">{message}</p>}
      {pageRows.length?pageRows.map(row=><RegisterCard key={row.xero_invoice_id} row={row} onReport={onReport} onQueue={onQueue}/>):<p className="dc-empty">No register records match these filters.</p>}
    </>}
  </div>
}
