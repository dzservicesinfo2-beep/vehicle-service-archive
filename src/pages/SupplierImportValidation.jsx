import { useEffect, useMemo, useRef, useState } from 'react'
import { supabase } from '../lib/supabase'
import { prepareSupplierStaging, readStagingResponse, summarizeStaging } from '../lib/supplierImportStaging'
import { validateSupplierBatch, supplierValidationSummary, supplierExtractionExample } from '../lib/supplierImportValidation'
import { reviewPage } from '../lib/supplierReviewModel'

const MAX_BYTES=10*1024*1024
const statuses={validation_passed:'Checks passed — original verification required',review:'Needs review',blocked:'Blocked by validation',non_parts:'Non-parts document'}
const scalar=value=>typeof value==='string'||typeof value==='number'?String(value):''
const shown=value=>scalar(value).trim()||'Not recorded'
const severityLabels={error:'Error',review:'Review',info:'Note'}
function Value({label,value}){return <div><small>{label}</small><strong>{value}</strong></div>}
function downloadJson(value,name){
  const url=URL.createObjectURL(new Blob([JSON.stringify(value,null,2)+'\n'],{type:'application/json;charset=utf-8'}))
  try{
    const anchor=document.createElement('a');anchor.href=url;anchor.download=name
    document.body.appendChild(anchor)
    try{anchor.click()}finally{anchor.remove()}
  }finally{setTimeout(()=>URL.revokeObjectURL(url),1000)}
}
function IssueList({issues}){
  return issues.length?<ul>{issues.map((item,i)=><li key={item.code+':'+i}><strong>{severityLabels[item.severity]||item.severity}{item.line_ref?' · '+item.line_ref:''}:</strong> {item.message}</li>)}</ul>:<p className="dc-footnote">No validation issues found in the structured values.</p>
}
function ValidationCard({result}){
  const r=result.invoice||{}
  return <article className="dc-card">
    <div className="dc-card-heading"><div><h2>{shown(r.supplier)}</h2><p>{shown(r.invoice_number)} · {shown(r.invoice_date)}</p></div><strong>{statuses[result.status]}</strong></div>
    <div className="dc-values">
      <Value label="Printed net" value={shown(r.invoice_total_ex_vat)+' '+scalar(r.currency)}/>
      <Value label="Printed VAT" value={shown(r.invoice_total_vat)+' '+scalar(r.currency)}/>
      <Value label="Printed gross" value={shown(r.invoice_total_inc_vat)+' '+scalar(r.currency)}/>
      <Value label="Extracted part lines" value={result.partLines}/>
      <Value label="Other extracted lines" value={result.nonPartLines}/>
      <Value label="Register candidates" value={result.metadataMatches}/>
      <Value label="Existing purchase references" value={result.existingPurchases||0}/>
    </div>
    <p className="dc-footnote">Original file reference: {shown(r.source_file_name)} · {shown(r.source_document_id)}</p>
    <details open={result.status==='blocked'||result.status==='review'}><summary>Validation findings ({result.issues.length})</summary><IssueList issues={result.issues}/></details>
  </article>
}
export default function SupplierImportValidation({documents,purchases,contextReady}){
  const inputRef=useRef(null)
  const requestId=useRef(0)
  const [loaded,setLoaded]=useState(null)
  const [reading,setReading]=useState(false)
  const [message,setMessage]=useState('')
  const [status,setStatus]=useState('')
  const [search,setSearch]=useState('')
  const [page,setPage]=useState(1)
  const [staging,setStaging]=useState(false)
  const [confirmed,setConfirmed]=useState(false)
  const [outcomes,setOutcomes]=useState([])
  const [stageMessage,setStageMessage]=useState('')
  const stagingRun=useRef(0)
  useEffect(()=>()=>{stagingRun.current++},[])
  const report=useMemo(()=>loaded&&contextReady?validateSupplierBatch(loaded.data,documents,purchases):null,[loaded,contextReady,documents,purchases])
  const summary=useMemo(()=>supplierValidationSummary(report),[report])
  const plan=useMemo(()=>prepareSupplierStaging(report),[report])
  const stageSummary=useMemo(()=>summarizeStaging(outcomes),[outcomes])
  const visible=useMemo(()=>{
    const q=search.trim().toLowerCase()
    return (report?.results||[]).filter(r=>(!status||r.status===status)&&(!q||[r.invoice?.supplier,r.invoice?.invoice_number,r.invoice?.source_file_name].some(v=>scalar(v).toLowerCase().includes(q))))
  },[report,status,search])
  const currentPage=reviewPage(visible,page,20)
  async function selectFile(event){
    const file=event.target.files?.[0]
    if(!file)return
    const id=++requestId.current
    setLoaded(null);setMessage('');setPage(1);setStatus('');setSearch('');setOutcomes([]);setStageMessage('');setConfirmed(false)
    if(file.size>MAX_BYTES){setReading(false);setMessage('File exceeds the 10 MB limit. Extract smaller batches.');return}
    if(!/\.json$/i.test(file.name)){setReading(false);setMessage('Select a structured extraction JSON file. Original PDF/ZIP extraction is a separate step.');return}
    setReading(true)
    try{
      const data=JSON.parse((await file.text()).replace(/^\uFEFF/,''))
      if(id===requestId.current)setLoaded({data,name:file.name})
    }catch{if(id===requestId.current)setMessage('The file is not valid JSON. No database changes were made.')}
    finally{if(id===requestId.current)setReading(false)}
  }
  function clear(){
    ++requestId.current
    if(inputRef.current)inputRef.current.value=''
    setLoaded(null);setReading(false);setMessage('');setPage(1);setStatus('');setSearch('');setOutcomes([]);setStageMessage('');setConfirmed(false)
  }
  function example(){
    try{downloadJson(supplierExtractionExample,'DZ_Services_Extraction_Format_Example.json');setMessage('Example file download requested. It contains synthetic data only.')}
    catch{setMessage('Could not start the example download.')}
  }
  async function stageValidated(){
    if(!confirmed||staging||!contextReady||!plan.eligible)return
    const id=++stagingRun.current
    setStaging(true);setConfirmed(false);setOutcomes(plan.skipped);setStageMessage('Sending validated candidates for server checks…')
    try{
      let done=0
      for(const batch of plan.batches){
        if(id!==stagingRun.current)return
        const {data,error}=await supabase.rpc('data_centre_stage_supplier_batch',{p_invoices:batch.map(r=>r.invoice)})
        if(id!==stagingRun.current)return
        if(error)throw Error('Staging request failed')
        const rows=readStagingResponse(batch,data)
        done+=rows.length
        setOutcomes(prev=>[...prev,...rows])
        setStageMessage('Checked '+done+' of '+plan.eligible+' candidates on the server.')
      }
      setStageMessage('Server staging finished. Review the outcomes and open the Import queue. No purchase prices have been written.')
    }catch{
      if(id===stagingRun.current)setStageMessage('Staging stopped. Earlier batches may have been saved. Refresh the Import queue before retrying; identical extractions cannot be staged twice.')
    }finally{
      if(id===stagingRun.current)setStaging(false)
    }
  }
  function exportReport(){
    if(!report)return
    try{
      downloadJson({schema_version:1,source_file:loaded.name,original_verification:'not_performed',purchase_rows_written:0,staging_outcomes:outcomes,summary,batch_issues:report.batchIssues,offline_review_handoff:report.handoff?loaded.data.review_handoff:null,
        invoices:report.results.map(r=>({index:r.index,supplier:scalar(r.invoice?.supplier),invoice_number:scalar(r.invoice?.invoice_number),source_file:scalar(r.invoice?.source_file_name),status:r.status,part_lines:r.partLines,non_part_lines:r.nonPartLines,register_candidates:r.metadataMatches,issues:r.issues}))},'DZ_Services_Supplier_Validation_Report.json')
      setMessage('Validation report download requested.')
    }catch{setMessage('Could not start the report download.')}
  }
  return <div className="dc-card">
    <div className="dc-card-heading"><div><h2>Validate extracted invoices</h2><p>Check structured invoice data before any purchase lines are imported.</p></div></div>
    <p className="dc-footnote">This preview accepts structured extraction batches, including the locally prepared original and vehicle review handoff, not the Hubdoc ZIP or PDFs themselves. Validation is local. Only when you choose to stage passing candidates are their extracted values submitted to the private review queue. The original file fingerprint is not verified against its bytes here.</p>
    <div className="dc-filters"><label>Extracted invoice batch (JSON)<input ref={inputRef} type="file" accept=".json,application/json" onChange={selectFile} disabled={staging}/></label></div>
    <div className="dc-toolbar"><button type="button" onClick={example}>Download extraction format example</button><button type="button" onClick={clear} disabled={staging||(!reading&&!loaded&&!message)}>Clear validation</button>{report&&<button type="button" onClick={exportReport}>Download validation report</button>}</div>
    {message&&<p role="status">{message}</p>}
    {reading&&<p role="status">Reading extraction file…</p>}
    {loaded&&!contextReady&&<p role="status">Waiting for the supplier register and purchase records. Refresh records if loading failed. Validation is not run without this context.</p>}
    {report&&<>
      <p className="dc-footnote">File: {loaded.name} · Original-document verification and final import are pending.</p>
      {report.handoff&&<p className="dc-footnote"><strong>Offline review handoff:</strong> {report.handoff.invoices} invoices · {report.handoff.partLines} reported exact archive comparisons. Vehicle snapshot: {report.handoff.archiveGeneratedAt}. These local checks are not authenticated evidence; the original and server approval remain separate.</p>}
      {report.batchIssues.length>0&&<div role="alert"><IssueList issues={report.batchIssues}/></div>}
      <div className="dc-values">
        <Value label="Extracted invoices" value={summary.invoices}/>
        <Value label="Validation checks passed" value={summary.passed}/>
        <Value label="Needs review" value={summary.review}/>
        <Value label="Blocked" value={summary.blocked}/>
        <Value label="Non-parts documents" value={summary.nonParts}/>
        <Value label="Extracted part lines" value={summary.partLines}/>
        <Value label="Other lines" value={summary.nonPartLines}/>
      </div>
      {report.results.length>0&&<>
        <div className="dc-filters"><label>Validation status<select value={status} onChange={e=>{setStatus(e.target.value);setPage(1)}}><option value="">All</option>{Object.entries(statuses).map(([v,label])=><option key={v} value={v}>{label}</option>)}</select></label><label>Search supplier or reference<input value={search} onChange={e=>{setSearch(e.target.value);setPage(1)}} placeholder="Supplier, invoice or file"/></label></div>
        <div className="dc-toolbar"><button type="button" disabled={currentPage.page<=1} onClick={()=>setPage(currentPage.page-1)}>Previous</button><button type="button" disabled={currentPage.page>=currentPage.pageCount} onClick={()=>setPage(currentPage.page+1)}>Next</button><span>{currentPage.from}–{currentPage.to} of {visible.length}</span></div>
        {currentPage.rows.length===0?<p className="dc-empty">No invoices match these filters.</p>:currentPage.rows.map(r=><ValidationCard key={r.index} result={r}/>)}
      </>}
      {(plan.eligible>0||plan.skipped.length>0||outcomes.length>0)&&<div className="dc-record">
        <h2>Stage candidates for original review</h2>
        <p>{plan.eligible} eligible invoice candidates. {plan.skipped.length>0&&plan.skipped.length+' oversized candidates need separate review.'}</p>
        <p className="dc-footnote">The server checks each invoice again. Staging is not approval; it does not create purchase or price-guide rows.</p>
        <label><input type="checkbox" checked={confirmed} disabled={staging||!plan.eligible} onChange={e=>setConfirmed(e.target.checked)}/> Send validated structured values to the private review queue.</label>
        <div className="dc-toolbar"><button type="button" disabled={!confirmed||staging||!plan.eligible||!contextReady} onClick={stageValidated}>{staging?'Staging…':'Stage validated candidates'}</button></div>
        {stageMessage&&<p role="status">{stageMessage}</p>}
        {outcomes.length>0&&<>
          <div className="dc-values"><Value label="Staged" value={stageSummary.staged}/><Value label="Already staged" value={stageSummary.already_staged}/><Value label="Needs review" value={stageSummary.review}/><Value label="Conflict" value={stageSummary.conflict}/></div>
          {outcomes.filter(row=>row.status==='review'||row.status==='conflict').map(row=><details key={row.index}><summary>{shown(row.supplier)} · {shown(row.invoice_number)} — {row.status}</summary><ul>{row.issues.map((issue,i)=><li key={i}>{issue.message}</li>)}</ul></details>)}
        </>}
      </div>}
      <p className="dc-footnote">No purchase price-guide entries are created from this screen. Original verification and final approval are separate steps.</p>
    </>}
  </div>
}

