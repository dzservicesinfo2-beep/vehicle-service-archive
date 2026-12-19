import { useEffect, useRef, useState } from 'react'
import { inspectSupplierOriginal, readyForOriginalReview, originalReviewPayload, readOriginalReviewOutcome, readPostingOutcome } from '../lib/supplierOriginalReview'
import { supabase } from '../lib/supabase'
import SupplierRevisionForm from './SupplierRevisionForm'

const PAGE_SIZE=10
const shown=v=>v===null||v===undefined||String(v).trim()===''?'Not recorded':String(v)
function Field({label,value}){return <div><small>{label}</small><strong>{shown(value)}</strong></div>}
function money(value,currency){return value==null?'Not recorded':shown(value)+' '+shown(currency)}
function ReviewControls({row,review,receipt,postingEnabled,held,onRefresh,onPosted}){
  const [evidence,setEvidence]=useState(null),[checks,setChecks]=useState({}),[working,setWorking]=useState(false),[reading,setReading]=useState(false),[message,setMessage]=useState(''),[confirmed,setConfirmed]=useState(false)
  const requestId=useRef(0)
  useEffect(()=>()=>{requestId.current++},[])
  async function pickOriginal(event){
    const id=++requestId.current,file=event.target.files?.[0]
    setEvidence(null);setChecks({});setMessage('');setReading(false)
    if(!file)return
    setReading(true)
    try{
      const data=await inspectSupplierOriginal(file,row.source_sha256)
      if(id===requestId.current){setEvidence(data);setMessage(data.matched?'Original file fingerprint matches. Compare every invoice line before recording approval.':'The file does not match the extracted original. Approval is blocked.')}
    }catch(error){if(id===requestId.current)setMessage(error.message||'Unable to check original file.')}
    finally{if(id===requestId.current)setReading(false)}
  }
  async function approve(){
    if(held||working||reading||!readyForOriginalReview(evidence,checks)||review||receipt)return
    setWorking(true);setMessage('')
    try{
      const {data,error}=await supabase.rpc('data_centre_review_supplier_original',originalReviewPayload(row.id,evidence,checks))
      if(error)throw Error('Request failed')
      if(readOriginalReviewOutcome(row.id,data)){onRefresh();return}
      setMessage(data.message||'Approval requires review.')
    }catch{setMessage('Approval could not be confirmed. Refresh the queue before retrying.')}
    finally{setWorking(false)}
  }
  async function post(){
    if(held||!postingEnabled||!review||receipt||!confirmed||working)return
    setWorking(true);setConfirmed(false);setMessage('')
    try{
      const {data,error}=await supabase.rpc('data_centre_finalize_supplier_invoice',{p_stage_id:row.id,p_confirm:true})
      if(error)throw Error('Request failed')
      if(readPostingOutcome(row.id,data)){onPosted();onRefresh();return}
      setMessage(data.message||'Posting requires review.')
    }catch{setMessage('Posting could not be confirmed. Refresh the queue and check the receipt before retrying.')}
    finally{setWorking(false)}
  }
  if(receipt)return <div className="dc-record"><strong>Posted to parts database</strong><p>{receipt.purchase_row_count} purchase rows · {new Date(receipt.posted_at).toLocaleString('en-IE')}</p><p className="dc-footnote">Original review recorded and invoice posted together with an import receipt. No sale links were created.</p></div>
  if(held)return <div className="dc-record"><strong>Reconciliation hold</strong><p>Resolve open discrepancies in the reconciliation queue before approval or posting. {review?'An earlier original review is retained in history.':''}</p></div>
  if(review)return <div className="dc-record"><strong>Original review recorded</strong><p>{review.original_file_name} · {new Date(review.reviewed_at).toLocaleString('en-IE')}</p><p className="dc-footnote">Reviewer attestation and matching local file fingerprint; the server did not inspect the original file.</p>
    {postingEnabled?<><label><input type="checkbox" checked={confirmed} disabled={working} onChange={e=>setConfirmed(e.target.checked)}/> Post the approved part rows and mark the supplier register extracted.</label><div className="dc-toolbar"><button type="button" disabled={!confirmed||working} onClick={post}>{working?'Posting…':'Post approved invoice'}</button></div></>:<p><strong>Final posting locked pending rollout testing.</strong></p>}
    {message&&<p role="status">{message}</p>}
  </div>
  const labels=[['invoice_identity','I compared the supplier, invoice number, date, currency and totals with the original.'],['all_lines','I compared every extracted line, including charges and discounts, with the original.'],['vehicle_and_prices','I checked the proposed vehicle details, quantities, part numbers, purchase prices and any retail prices against the original.']]
  return <details className="dc-record"><summary>Review the original invoice</summary>
    <p>Choose the exact original file used for extraction, then compare it with the values above. Only its locally calculated fingerprint, filename, size and your review confirmation are submitted. The file itself stays on this device.</p>
    <label>Original invoice file<input type="file" onChange={pickOriginal} disabled={working}/></label>
    {reading&&<p role="status">Checking original file fingerprint…</p>}
    {evidence?.matched&&labels.map(([key,label])=><label key={key} style={{display:'block',margin:'8px 0'}}><input type="checkbox" checked={checks[key]===true} disabled={working} onChange={e=>setChecks(prev=>({...prev,[key]:e.target.checked}))}/> {label}</label>)}
    <div className="dc-toolbar"><button type="button" disabled={working||reading||!readyForOriginalReview(evidence,checks)} onClick={approve}>{working?'Recording…':'Record original review'}</button></div>
    {message&&<p role="status">{message}</p>}
    <p className="dc-footnote">Approval records your review only. It does not import purchases.</p>
  </details>
}

function QueueInvoice({row,review,receipt,postingEnabled,held,cases,onRefresh,onPosted,onReport,onRevised}){
  const invoice=row.invoice_payload||{},assessment=row.server_assessment||{}
  const lines=Array.isArray(assessment.proposed_rows)?assessment.proposed_rows:[]
  return <article className="dc-card">
    <div className="dc-card-heading"><div><h2>{shown(invoice.supplier)}</h2><p>{shown(invoice.invoice_number)} · {shown(invoice.invoice_date)}</p></div><strong>{!row.is_current?'Superseded':receipt?'Posted':held?'Reconciliation hold':review?'Original review recorded':'Original verification pending'}</strong></div>
    <div className="dc-values">
      <Field label="Revision" value={row.revision_no}/>
      <Field label="Printed net" value={money(invoice.invoice_total_ex_vat,invoice.currency)}/>
      <Field label="Printed VAT" value={money(invoice.invoice_total_vat,invoice.currency)}/>
      <Field label="Printed gross" value={money(invoice.invoice_total_inc_vat,invoice.currency)}/>
      <Field label="Proposed part rows" value={lines.length}/>
      <Field label="Non-parts lines" value={assessment.non_part_lines}/>
      <Field label="Staged" value={row.staged_at?new Date(row.staged_at).toLocaleString('en-IE'):'Not recorded'}/>
    </div>
    <p className="dc-footnote">Source: {shown(invoice.source_file_name)} · Register ID: {row.xero_invoice_id}</p>
    {row.revision_no>1&&<div className="dc-record"><strong>Correction history</strong><p style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>{row.revision_note}</p><p className="dc-footnote">Evidence: {shown(row.revision_evidence_reference)} · Case: {row.revision_case_id}</p><p className="dc-footnote">Prior revision: {row.supersedes_stage_id}</p></div>}
    <details><summary>Proposed purchase rows ({lines.length})</summary>
      {lines.map((part,i)=><div className="dc-record" key={part.source_line_ref||i}>
        <strong>{shown(part.part_name)}</strong>{part.supplier_part_number&&<p className="dc-footnote">Supplier part number: {part.supplier_part_number}</p>}
        <div className="dc-meta"><span>{[part.registration,part.make,part.model,part.vehicle_year].filter(Boolean).join(' · ')||'Vehicle not recorded'}</span><span>{shown(part.source_line_ref)}</span></div>
        <div className="dc-values">
          <Field label="Quantity" value={part.quantity}/>
          <Field label="Unit purchase excl. VAT" value={money(part.unit_cost_ex_vat,invoice.currency)}/>
          <Field label="Unit purchase incl. VAT" value={money(part.unit_cost_inc_vat,invoice.currency)}/>
          <Field label={'Recommended retail per unit'+(part.retail_vat_included===true?' incl. VAT':part.retail_vat_included===false?' excl. VAT':'')} value={money(part.recommended_retail,invoice.currency)}/>
        </div>
        <p className="dc-footnote">{shown(part.original_description)} · Vehicle identity from invoice only; fitment not confirmed.</p>
      </div>)}
    </details>
    <details><summary>All extracted invoice lines ({Array.isArray(invoice.lines)?invoice.lines.length:0})</summary>
      {(Array.isArray(invoice.lines)?invoice.lines:[]).map((line,i)=><div className="dc-record" key={line.line_ref||i}><strong>{shown(line.description)}</strong><p className="dc-footnote">{shown(line.line_type)} · {shown(line.line_ref)} · {shown(line.part_number)}</p>
      <div className="dc-values"><Field label="Quantity" value={line.quantity}/><Field label="Unit excl. VAT" value={money(line.unit_ex_vat,invoice.currency)}/><Field label="Line net" value={money(line.line_ex_vat,invoice.currency)}/><Field label="Line VAT" value={money(line.line_vat,invoice.currency)}/><Field label="Line gross" value={money(line.line_inc_vat,invoice.currency)}/></div>
      </div>)}
    </details>
    <details><summary>Original-document reference</summary><p className="dc-footnote">Source system: {shown(invoice.source_system)} · Document ID: {shown(invoice.source_document_id)}</p><p style={{overflowWrap:'anywhere'}} className="dc-footnote">Extracted file fingerprint: {row.source_sha256}</p><p className="dc-footnote">A staged fingerprint is not proof of original-file verification.</p></details>
    {held&&receipt&&<p><strong>Open reconciliation case — posted rows remain unchanged.</strong></p>}
    {!row.is_current?<div className="dc-record"><strong>Historical revision — no further approval or posting</strong><p className="dc-footnote">Superseded by {row.superseded_by_stage_id}. {review?'An original review was recorded for this version and is retained for audit only.':'No original approval was recorded for this version.'}</p></div>:<>
      <div className="dc-toolbar"><button type="button" onClick={()=>onReport(row.xero_invoice_id,row.id)}>Record discrepancy</button></div>
      {held&&!receipt&&<SupplierRevisionForm row={row} cases={cases} onRevised={onRevised}/>}
      <ReviewControls row={row} review={review} receipt={receipt} postingEnabled={postingEnabled} held={held} onRefresh={onRefresh} onPosted={onPosted}/>
    </>}
  </article>
}
export default function SupplierImportQueue({onPosted=()=>{},onReport=()=>{}}){
  const [page,setPage]=useState(1),[refresh,setRefresh]=useState(0),[filter,setFilter]=useState(''),[scope,setScope]=useState('current'),[notice,setNotice]=useState('')
  const [result,setResult]=useState({key:'',status:'loading',rows:[],count:0})
  const key=JSON.stringify([page,refresh,filter,scope])
  const active=result.key===key
  const status=active?result.status:'loading'
  const total=active?result.count:0
  useEffect(()=>{
    let cancelled=false
    async function read(){
      try{
        let query=supabase.from('data_centre_supplier_import_revision_queue').select('id,xero_invoice_id,source_sha256,invoice_payload,server_assessment,staged_at,revision_no,supersedes_stage_id,revision_case_id,revision_note,revision_evidence_reference,superseded_by_stage_id,is_current',{count:'exact'})
        if(scope==='current'||scope==='history')query=query.eq('is_current',scope==='current')
        if(filter.trim())query=query.ilike('invoice_payload->>supplier','%'+filter.trim().replace(/[\\%_]/g,'\\$&')+'%')
        const {data,error,count}=await query.order('staged_at',{ascending:false}).order('id',{ascending:false}).range((page-1)*PAGE_SIZE,page*PAGE_SIZE-1)
        if(error||!Array.isArray(data)||!Number.isInteger(count))throw Error('Queue unavailable')
        const ids=data.map(row=>row.id)
        const registerIds=[...new Set(data.map(row=>row.xero_invoice_id))]
        const [reviews,receipts,gate,holds]=await Promise.all([
          ids.length?supabase.from('data_centre_supplier_original_reviews').select('stage_id,original_file_name,reviewed_at').in('stage_id',ids):Promise.resolve({data:[]}),
          ids.length?supabase.from('data_centre_supplier_import_receipts').select('stage_id,posted_at,purchase_row_count').in('stage_id',ids):Promise.resolve({data:[]}),
          supabase.rpc('data_centre_supplier_import_posting_status'),
          registerIds.length?supabase.from('data_centre_supplier_reconciliation_queue').select('id,xero_invoice_id,category,details',{count:'exact'}).in('xero_invoice_id',registerIds).eq('status','open'):Promise.resolve({data:[],count:0})
        ])
        if(reviews.error||receipts.error||holds.error||!Array.isArray(holds.data)||holds.count!==holds.data.length||!Array.isArray(reviews.data)||!Array.isArray(receipts.data))throw Error('Review receipts unavailable')
        if(!cancelled)setResult({key,status:'ready',rows:data,count,reviews:Object.fromEntries(reviews.data.map(r=>[r.stage_id,r])),receipts:Object.fromEntries(receipts.data.map(r=>[r.stage_id,r])),postingEnabled:!gate.error&&gate.data===true,heldIds:new Set(holds.data.map(h=>h.xero_invoice_id)),casesByRegister:holds.data.reduce((out,c)=>{(out[c.xero_invoice_id]||=([])).push(c);return out},{})})
      }catch{if(!cancelled)setResult({key,status:'error',rows:[],count:0})}
    }
    const timer=setTimeout(read,filter?250:0)
    return()=>{cancelled=true;clearTimeout(timer)}
  },[key,page,filter,scope])
  return <div className="dc-card">
    <div className="dc-card-heading"><div><h2>Supplier import queue</h2><p>Server-checked invoices, original reviews and posting receipts.</p></div></div>
    <p className="dc-footnote">Review the original file before approving an invoice. Corrections create new revisions rather than overwriting evidence. Posting remains locked until rollout testing is complete.</p>
    <div className="dc-filters"><label>Revision view<select value={scope} onChange={e=>{setScope(e.target.value);setPage(1);setNotice('')}}><option value="current">Current versions</option><option value="history">Superseded history</option><option value="all">All revisions</option></select></label><label>Filter by supplier<input value={filter} maxLength={120} onChange={e=>{setFilter(e.target.value);setPage(1)}} placeholder="Supplier name"/></label></div>
    <div className="dc-toolbar"><button type="button" onClick={()=>{setFilter('');setScope('current');setNotice('');setPage(1);setRefresh(n=>n+1)}}>Reset and refresh</button></div>
    {notice&&<p role="status">{notice}</p>}
    {status==='loading'?<p role="status">Loading private queue…</p>:status==='error'?<p role="alert">Could not load the queue. Refresh to retry.</p>:<>
      <div className="dc-toolbar"><button type="button" disabled={page<=1} onClick={()=>setPage(p=>p-1)}>Previous</button><button type="button" disabled={page*PAGE_SIZE>=total} onClick={()=>setPage(p=>p+1)}>Next</button><span>{total?((page-1)*PAGE_SIZE+1)+'–'+Math.min(page*PAGE_SIZE,total):'0'} of {total}</span></div>
      {result.rows.length?result.rows.map(row=><QueueInvoice key={row.id} row={row} review={result.reviews[row.id]} receipt={result.receipts[row.id]} postingEnabled={result.postingEnabled} held={result.heldIds.has(row.xero_invoice_id)} cases={result.casesByRegister[row.xero_invoice_id]||[]} onReport={onReport} onRevised={data=>{setNotice('Revision '+data.revision_no+' is recorded. Resolve the open case after checking corrected data, then record a fresh original review.');setScope('current');setPage(1);setRefresh(n=>n+1)}} onRefresh={()=>setRefresh(n=>n+1)} onPosted={onPosted}/>):<p className="dc-empty">{filter?'No invoice revisions match this supplier.':scope==='history'?'No superseded revisions.':'No invoices are staged yet.'}</p>}
    </>}
  </div>
}
