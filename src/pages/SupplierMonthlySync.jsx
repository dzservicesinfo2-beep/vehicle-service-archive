import {useEffect,useRef,useState} from 'react'
import {supabase} from '../lib/supabase'
import {syncStatuses,parseWindsorSupplierPull,planSupplierMonthlySync} from '../lib/supplierMonthlySync'

// Organisation identifier, not credentials. The connector is not called from the browser.
const ACCOUNT='afd9d182-7e5b-4648-b453-c56988e9180a'
const FIELDS='xero_invoice_id,supplier,invoice_number,invoice_date,currency,invoice_total,xero_status,has_attachment'
const BATCH=250, PAGE=25
const dublinDay=()=>{const p=Object.fromEntries(new Intl.DateTimeFormat('en-IE',{timeZone:'Europe/Dublin',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date()).map(x=>[x.type,x.value]));return `${p.year}-${p.month}-${p.day}`} 
const labels={supplier:'Supplier',invoice_number:'Reference',invoice_date:'Invoice date',currency:'Currency',invoice_total:'Invoice total',xero_status:'Xero status',has_attachment:'Attachment reported'}
const visibleValue=v=>v==null?'Not recorded':typeof v==='boolean'?(v?'Yes':'No'):String(v)
async function readRegister(){
  const rows=[];let expected=null
  const gate=await supabase.rpc('data_centre_supplier_import_posting_status')
  if(gate.error||typeof gate.data!=='boolean')throw Error('Authorised Data Centre access could not be verified.')
  for(let offset=0;;offset+=BATCH){
    const {data,error,count}=await supabase.from('data_centre_supplier_documents').select(FIELDS,{count:'exact'}).order('xero_invoice_id').range(offset,offset+BATCH-1)
    if(error||!Array.isArray(data)||!Number.isInteger(count)||count<0||data.length>BATCH)throw Error('Register snapshot unavailable.')
    if(expected===null)expected=count
    if(count!==expected)throw Error('Register changed while loading. Retry the comparison.')
    rows.push(...data);if(rows.length>=expected||data.length<BATCH)break
  }
  if(rows.length!==expected)throw Error('Register snapshot is incomplete.')
  return {rows,expected}
}
function download(result){
  const url=URL.createObjectURL(new Blob([JSON.stringify(result,null,2)],{type:'application/json'}))
  const a=document.createElement('a');a.href=url;a.download='DZ_Services_Supplier_Sync_Preview_'+result.month+'.json';document.body.appendChild(a)
  try{a.click()}finally{a.remove();setTimeout(()=>URL.revokeObjectURL(url),1000)}
}
function Metric({label,value}){return <div><small>{label}</small><strong>{value}</strong></div>}
export default function SupplierMonthlySync({refreshKey}){
  const today=dublinDay(),[month,setMonth]=useState(today.slice(0,7)),[through,setThrough]=useState(today),[file,setFile]=useState(null)
  const [result,setResult]=useState(null),[error,setError]=useState(''),[busy,setBusy]=useState(false),[filter,setFilter]=useState('attention'),[page,setPage]=useState(1)
  const epoch=useRef(0)
  function invalidate(){epoch.current++;setResult(null);setBusy(false);setError('');setPage(1)}
  useEffect(()=>{invalidate();return()=>{epoch.current++}},[refreshKey])
  function selectMonth(v){invalidate();setMonth(v);if(/^\d{4}-\d{2}$/.test(v)){const [y,m]=v.split('-').map(Number);setThrough(v===today.slice(0,7)?today:new Date(Date.UTC(y,m,0)).toISOString().slice(0,10))}else setThrough('')}
  async function compare(){
    invalidate();const run=epoch.current;setBusy(true)
    try{
      if(!file||file.size>3*1024*1024)throw Error('Select a connector response JSON of 3 MB or less.')
      const response=JSON.parse(await file.text())
      const pull=parseWindsorSupplierPull(response,{accountId:ACCOUNT,month,through})
      const register=await readRegister(),plan=planSupplierMonthlySync(pull,register.rows,register.expected)
      if(run===epoch.current){setResult({...plan,comparedAt:new Date().toISOString()});setFilter('attention');setPage(1)}
    }catch(e){if(run===epoch.current)setError(e instanceof SyntaxError?'The selected file is not valid JSON.':e.message||'Comparison failed.')}
    finally{if(run===epoch.current)setBusy(false)}
  }
  const rows=result?.records.filter(r=>filter==='all'||(filter==='attention'?(r.status!=='unchanged'||r.issues.length>0):filter===r.status))||[]
  const pages=Math.max(1,Math.ceil(rows.length/PAGE)),pageNow=Math.min(page,pages)
  return <div className="dc-card">
    <div className="dc-card-heading"><div><h2>Monthly synchronisation preview</h2><p>Compare a supplier metadata pull with the full register before any import.</p></div><strong>Read only</strong></div>
    <p className="dc-footnote">The automatic source connection is not yet enabled in this portal. A completed Xero connector response can be compared locally; no source file or credentials are uploaded. An empty or partial pull never deletes existing records or proves a month has no invoices.</p>
    <div className="dc-filters"><label>Invoice month<input type="month" min="2026-05" max={today.slice(0,7)} value={month} onChange={e=>selectMonth(e.target.value)}/></label><label>Pull through<input type="date" min={month+'-01'} max={today} value={through} onChange={e=>{invalidate();setThrough(e.target.value)}}/></label><label>Source response (JSON)<input type="file" accept=".json,application/json" onChange={e=>{invalidate();setFile(e.target.files?.[0]||null)}}/></label></div>
    <div className="dc-toolbar"><button type="button" disabled={busy||!file||!month||!through||through>today} onClick={compare}>{busy?'Comparing…':'Compare with register'}</button>{result&&<button type="button" onClick={()=>download(result)}>Export comparison report</button>}</div>
    {error&&<p role="alert">{error}</p>}
    {result&&<>
      <p><strong>Source coverage unverified · No changes written</strong></p><p className="dc-footnote">Compared {new Date(result.comparedAt).toLocaleString('en-IE')} · {result.first} to {result.through}. Counts are returned metadata records, not verified original documents.</p>
      {result.sourceRows===0&&<p role="status">No source rows returned. This result cannot establish an empty invoice month.</p>}
      <div className="dc-values"><Metric label="Source rows" value={result.sourceRows}/><Metric label="Register rows checked" value={result.registerRows}/>{Object.entries(syncStatuses).map(([k,label])=><Metric key={k} label={label} value={result.counts[k]}/>)}<Metric label="Rows with review issues" value={result.withIssues}/></div>
      <details className="dc-record"><summary>Source Xero lifecycle status</summary><div className="dc-values">{Object.entries(result.statusCounts).map(([k,v])=><Metric key={k} label={k} value={v}/>)}</div><p className="dc-footnote">Draft, submitted, deleted and voided records are not ready for automated parts import.</p></details>
      <div className="dc-filters"><label>Comparison filter<select value={filter} onChange={e=>{setFilter(e.target.value);setPage(1)}}><option value="attention">Changes or review issues</option><option value="all">All records</option>{Object.entries(syncStatuses).map(([k,label])=><option key={k} value={k}>{label}</option>)}</select></label></div>
      <div className="dc-toolbar"><button type="button" disabled={pageNow<=1} onClick={()=>setPage(pageNow-1)}>Previous</button><button type="button" disabled={pageNow>=pages} onClick={()=>setPage(pageNow+1)}>Next</button><span>{rows.length} records · Page {pageNow}/{pages}</span></div>
      {rows.slice((pageNow-1)*PAGE,pageNow*PAGE).map(r=>{const row=r.current||r.prior;return <article className="dc-record" key={r.id}><strong>{visibleValue(row.supplier)} · {visibleValue(row.invoice_number)}</strong><p>{visibleValue(row.invoice_date)} · {syncStatuses[r.status]}</p>{r.changes.length>0&&<ul>{r.changes.map(c=><li key={c.field}>{labels[c.field]}: {visibleValue(c.before)} → {visibleValue(c.after)}</li>)}</ul>}{r.issues.length>0&&<ul>{r.issues.map(i=><li key={i}>{i}</li>)}</ul>}</article>})}
      {rows.length===0&&<p>No records match this filter.</p>}
    </>}
  </div>
}
