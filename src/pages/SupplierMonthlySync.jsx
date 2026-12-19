import {useEffect,useRef,useState} from 'react'
import {supabase} from '../lib/supabase'
import {syncStatuses,parseWindsorSupplierPull,planSupplierMonthlySync,syncRunPayload,verifySyncRunReceipt} from '../lib/supplierMonthlySync'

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
  const [receipt,setReceipt]=useState(null),[saveBusy,setSaveBusy]=useState(false),[historyRefresh,setHistoryRefresh]=useState(0)
  const pullRef=useRef(null)
  const epoch=useRef(0)
  function invalidate(){epoch.current++;pullRef.current=null;setResult(null);setReceipt(null);setBusy(false);setSaveBusy(false);setError('');setPage(1)}
  useEffect(()=>{invalidate();return()=>{epoch.current++}},[refreshKey])
  function selectMonth(v){invalidate();setMonth(v);if(/^\d{4}-\d{2}$/.test(v)){const [y,m]=v.split('-').map(Number);setThrough(v===today.slice(0,7)?today:new Date(Date.UTC(y,m,0)).toISOString().slice(0,10))}else setThrough('')}
  async function compare(){
    invalidate();const run=epoch.current;setBusy(true)
    try{
      if(!file||file.size>3*1024*1024)throw Error('Select a connector response JSON of 3 MB or less.')
      const response=JSON.parse(await file.text())
      const pull=parseWindsorSupplierPull(response,{accountId:ACCOUNT,month,through})
      const register=await readRegister(),plan=planSupplierMonthlySync(pull,register.rows,register.expected)
      if(run===epoch.current){pullRef.current=pull;setResult({...plan,comparedAt:new Date().toISOString()});setFilter('attention');setPage(1)}
    }catch(e){if(run===epoch.current)setError(e instanceof SyntaxError?'The selected file is not valid JSON.':e.message||'Comparison failed.')}
    finally{if(run===epoch.current)setBusy(false)}
  }
  async function saveComparison(){
    const pull=pullRef.current;if(!pull||saveBusy)return
    const run=epoch.current;setSaveBusy(true);setError('')
    try{
      const {data,error}=await supabase.rpc('data_centre_record_supplier_sync_run',syncRunPayload(pull))
      if(error)throw Error('Could not confirm audit save. Refresh history before retrying.')
      const verified=verifySyncRunReceipt(data,pull)
      if(run===epoch.current){setReceipt(verified);setHistoryRefresh(n=>n+1)}
    }catch(e){if(run===epoch.current)setError(e.message||'Audit save could not be confirmed.')}
    finally{if(run===epoch.current)setSaveBusy(false)}
  }
  const rows=result?.records.filter(r=>filter==='all'||(filter==='attention'?(r.status!=='unchanged'||r.issues.length>0):filter===r.status))||[]
  const pages=Math.max(1,Math.ceil(rows.length/PAGE)),pageNow=Math.min(page,pages)
  return <div className="dc-card">
    <div className="dc-card-heading"><div><h2>Monthly synchronisation preview</h2><p>Compare a supplier metadata pull with the full register before any import.</p></div><strong>Review only</strong></div>
    <p className="dc-footnote">Connector retrieval attempts are recorded in the history below. A completed Xero connector response can also be compared locally. Only minimal invoice metadata is saved if you choose to record the comparison; no source file or credentials are uploaded. An empty or partial pull never deletes existing records or proves a month has no invoices.</p>
    <div className="dc-filters"><label>Invoice month<input type="month" min="2026-05" max={today.slice(0,7)} value={month} onChange={e=>selectMonth(e.target.value)}/></label><label>Pull through<input type="date" min={month+'-01'} max={today} value={through} onChange={e=>{invalidate();setThrough(e.target.value)}}/></label><label>Source response (JSON)<input type="file" accept=".json,application/json" onChange={e=>{invalidate();setFile(e.target.files?.[0]||null)}}/></label></div>
    <div className="dc-toolbar"><button type="button" disabled={busy||saveBusy||!file||!month||!through||through>today} onClick={compare}>{busy?'Comparing…':'Compare with register'}</button>{result&&<><button type="button" onClick={()=>download(result)}>Export comparison report</button><button type="button" disabled={saveBusy||!!receipt} onClick={saveComparison}>{saveBusy?'Recording…':receipt?'Recorded':'Save to review queue'}</button></>}</div>
    {error&&<p role="alert">{error}</p>}
    {result&&<>
      <p><strong>Source coverage unverified · No register or financial changes written</strong></p><p className="dc-footnote">Compared {new Date(result.comparedAt).toLocaleString('en-IE')} · {result.first} to {result.through}. Counts are returned metadata records, not verified original documents.</p>
      {receipt&&<div className="dc-record" role="status"><strong>{receipt.status==='already_recorded'?'Existing audit receipt confirmed':'Comparison saved to review queue'}</strong><p>Server comparison: {Object.entries(syncStatuses).map(([k,label])=>label+': '+(receipt.counts[k]||0)).join(' · ')}. No invoice data applied.</p></div>}
      {result.sourceRows===0&&<p role="status">No source rows returned. This result cannot establish an empty invoice month.</p>}
      <div className="dc-values"><Metric label="Source rows" value={result.sourceRows}/><Metric label="Register rows checked" value={result.registerRows}/>{Object.entries(syncStatuses).map(([k,label])=><Metric key={k} label={label} value={result.counts[k]}/>)}<Metric label="Rows with review issues" value={result.withIssues}/></div>
      <details className="dc-record"><summary>Source Xero lifecycle status</summary><div className="dc-values">{Object.entries(result.statusCounts).map(([k,v])=><Metric key={k} label={k} value={v}/>)}</div><p className="dc-footnote">Draft, submitted, deleted and voided records are not ready for automated parts import.</p></details>
      <div className="dc-filters"><label>Comparison filter<select value={filter} onChange={e=>{setFilter(e.target.value);setPage(1)}}><option value="attention">Changes or review issues</option><option value="all">All records</option>{Object.entries(syncStatuses).map(([k,label])=><option key={k} value={k}>{label}</option>)}</select></label></div>
      <div className="dc-toolbar"><button type="button" disabled={pageNow<=1} onClick={()=>setPage(pageNow-1)}>Previous</button><button type="button" disabled={pageNow>=pages} onClick={()=>setPage(pageNow+1)}>Next</button><span>{rows.length} records · Page {pageNow}/{pages}</span></div>
      {rows.slice((pageNow-1)*PAGE,pageNow*PAGE).map(r=>{const row=r.current||r.prior;return <article className="dc-record" key={r.id}><strong>{visibleValue(row.supplier)} · {visibleValue(row.invoice_number)}</strong><p>{visibleValue(row.invoice_date)} · {syncStatuses[r.status]}</p>{r.changes.length>0&&<ul>{r.changes.map(c=><li key={c.field}>{labels[c.field]}: {visibleValue(c.before)} → {visibleValue(c.after)}</li>)}</ul>}{r.issues.length>0&&<ul>{r.issues.map(i=><li key={i}>{i}</li>)}</ul>}</article>})}
      {rows.length===0&&<p>No records match this filter.</p>}
    </>}
    <RetrievalHistory refreshKey={`${refreshKey}:${historyRefresh}`}/><SyncHistory refreshKey={`${refreshKey}:${historyRefresh}`}/>
  </div>
}

const issueLabels={source_coverage_unverified:'Not returned; coverage unverified',incomplete_metadata:'Incomplete invoice metadata',negative_total:'Negative total',source_lifecycle:'Xero lifecycle requires review',attachment_not_reported:'Attachment not reported',repeated_reference:'Repeated supplier reference'}
function SyncHistory({refreshKey}){
  const [runs,setRuns]=useState({key:'',state:'loading',rows:[]}),[runPage,setRunPage]=useState(0),[selected,setSelected]=useState(null),[candidatePage,setCandidatePage]=useState(0),[filter,setFilter]=useState(''),[items,setItems]=useState({key:'',rows:[],count:0,state:'loading'})
  const key=`${refreshKey}:${runPage}`,candidateKey=JSON.stringify([refreshKey,selected?.id,candidatePage,filter])
  useEffect(()=>{let cancelled=false;async function load(){try{const {data,error,count}=await supabase.from('data_centre_supplier_sync_runs').select('id,period_start,period_through,source_count,register_count,recorded_at,source_coverage,source_mode',{count:'exact'}).order('recorded_at',{ascending:false}).order('id').range(runPage*20,runPage*20+19);if(error||!Array.isArray(data)||!Number.isInteger(count))throw Error();if(!cancelled)setRuns({key,state:'ready',rows:data,count})}catch{if(!cancelled)setRuns({key,state:'error',rows:[],count:0})}}load();return()=>{cancelled=true}},[key])
  useEffect(()=>{if(!selected)return;let cancelled=false;async function load(){try{let q=supabase.from('data_centre_supplier_sync_candidates').select('xero_invoice_id,comparison_status,source_values,register_values,issue_codes',{count:'exact'}).eq('run_id',selected.id).order('xero_invoice_id');if(filter)q=q.eq('comparison_status',filter);const {data,error,count}=await q.range(candidatePage*PAGE,candidatePage*PAGE+PAGE-1);if(error||!Array.isArray(data)||!Number.isInteger(count))throw Error();if(!cancelled)setItems({key:candidateKey,state:'ready',rows:data,count})}catch{if(!cancelled)setItems({key:candidateKey,state:'error',rows:[],count:0})}}load();return()=>{cancelled=true}},[candidateKey])
  const historyReady=runs.key===key&&runs.state==='ready',detailReady=items.key===candidateKey&&items.state==='ready'
  return <section className="dc-record" aria-label="Saved synchronisation history"><h2>Synchronisation history and review queue</h2><p className="dc-footnote">Saved comparisons are historical snapshots, not confirmed source data. Changes and omissions are review candidates only.</p>
  {!historyReady?<p role={runs.state==='error'?'alert':'status'}>{runs.key===key&&runs.state==='error'?'Unable to read sync history. Refresh records.':'Loading sync history…'}</p>:runs.rows.length===0?<p>No saved comparisons on this page.</p>:<>
    <div className="dc-toolbar"><button type="button" disabled={runPage===0} onClick={()=>{setRunPage(n=>n-1);setSelected(null)}}>Previous runs</button><button type="button" disabled={(runPage+1)*20>=runs.count} onClick={()=>{setRunPage(n=>n+1);setSelected(null)}}>Next runs</button><span>{runs.count} saved comparisons</span></div>
    {runs.rows.map(r=><div className="dc-record" key={r.id}><button type="button" aria-pressed={selected?.id===r.id} onClick={()=>{setSelected(r);setCandidatePage(0);setFilter('')}}>{r.period_start} – {r.period_through}</button><p>{new Date(r.recorded_at).toLocaleString('en-IE')} · {r.source_mode==='connector_retrieval'?'Connector retrieval':'Reviewer upload'} · {r.source_count} source records · {r.register_count} register records checked</p></div>)}
  </>}
  {selected&&<div><h3>Saved comparison details</h3><div className="dc-filters"><label>Candidate status<select value={filter} onChange={e=>{setFilter(e.target.value);setCandidatePage(0)}}><option value="">All</option>{Object.entries(syncStatuses).map(([k,label])=><option key={k} value={k}>{label}</option>)}</select></label></div>
    {!detailReady?<p role={items.state==='error'?'alert':'status'}>{items.key===candidateKey&&items.state==='error'?'Could not load comparison details.':'Loading comparison details…'}</p>:<><div className="dc-toolbar"><button type="button" disabled={candidatePage===0} onClick={()=>setCandidatePage(n=>n-1)}>Previous</button><button type="button" disabled={(candidatePage+1)*PAGE>=items.count} onClick={()=>setCandidatePage(n=>n+1)}>Next</button><span>{items.count} records</span></div>{items.rows.map(c=>{const r=c.source_values||c.register_values,changes=c.source_values&&c.register_values?Object.keys(labels).filter(k=>c.source_values[k]!==c.register_values[k]):[];return <article className="dc-record" key={c.xero_invoice_id}><strong>{visibleValue(r?.supplier)} · {visibleValue(r?.invoice_number)}</strong><p>{visibleValue(r?.invoice_date)} · {syncStatuses[c.comparison_status]}</p>{changes.length>0&&<ul>{changes.map(k=><li key={k}>{labels[k]}: {visibleValue(c.register_values[k])} → {visibleValue(c.source_values[k])}</li>)}</ul>}{c.issue_codes?.length>0&&<ul>{c.issue_codes.map(k=><li key={k}>{issueLabels[k]||k}</li>)}</ul>}</article>})}{items.count===0&&<p>No records match this filter.</p>}</>}
  </div>}
  </section>
}

const retrievalLabels={completed:'Source returned records',empty:'No rows returned — coverage unverified',pending:'Provider pull pending',provider_error:'Provider error',invalid_response:'Invalid or incomplete response',unavailable:'Source unavailable'}
function RetrievalHistory({refreshKey}){
  const [page,setPage]=useState(0),[state,setState]=useState({key:'',status:'loading',rows:[],count:0}),key=`${refreshKey}:${page}`
  useEffect(()=>{let cancelled=false;async function load(){try{const {data,error,count}=await supabase.from('data_centre_supplier_retrieval_attempts').select('attempt_key,period_start,period_through,outcome,source_count,sync_run_id,recorded_at',{count:'exact'}).order('recorded_at',{ascending:false}).order('attempt_key').range(page*15,page*15+14);if(error||!Array.isArray(data)||!Number.isInteger(count))throw Error();if(!cancelled)setState({key,status:'ready',rows:data,count})}catch{if(!cancelled)setState({key,status:'error',rows:[],count:0})}}load();return()=>{cancelled=true}},[key])
  const ready=state.key===key&&state.status==='ready'
  return <section className="dc-record" aria-label="Connector retrieval history"><h2>Connector retrieval history</h2><p className="dc-footnote">This records provider outcomes, not successful parts imports. Failed or empty pulls never erase invoices.</p>
  {!ready?<p role={state.key===key&&state.status==='error'?'alert':'status'}>{state.key===key&&state.status==='error'?'Unable to read retrieval history. Refresh records.':'Loading retrieval history…'}</p>:<>
    <div className="dc-toolbar"><button type="button" disabled={page===0} onClick={()=>setPage(n=>n-1)}>Previous</button><button type="button" disabled={(page+1)*15>=state.count} onClick={()=>setPage(n=>n+1)}>Next</button><span>{state.count} retrieval attempts</span></div>
    {state.rows.map(r=><article className="dc-record" key={r.attempt_key}><strong>{r.period_start} – {r.period_through}</strong><p>{retrievalLabels[r.outcome]||r.outcome}{r.source_count!==null?' · '+r.source_count+' source records':''}</p><small>{new Date(r.recorded_at).toLocaleString('en-IE')} · {r.attempt_key.startsWith('pilot:')?'Pilot':'Scheduled cycle'}{r.sync_run_id?' · Comparison queue recorded':''}</small></article>)}
    {state.rows.length===0&&<p>No retrieval attempts recorded on this page.</p>}
  </>}
  </section>
}
