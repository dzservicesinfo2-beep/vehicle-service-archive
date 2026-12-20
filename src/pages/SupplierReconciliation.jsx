import { useEffect, useMemo, useRef, useState } from 'react'
import { supabase } from '../lib/supabase'
import { reconciliationCategories, resolutionBases, makeReconciliationCase, makeReconciliationResolution, readReconciliationOutcome } from '../lib/supplierReconciliation'

const PAGE=20,emptyForm={documentId:'',stageId:null,category:'',details:'',reference:''}
const fieldList='id,xero_invoice_id,stage_id,category,details,evidence_reference,opened_at,supplier,invoice_number,invoice_date,currency,invoice_total,possible_duplicate,needs_reconciliation,import_status,status,resolution_basis,resolution_details,resolution_reference,resolved_at'
const shown=v=>v==null||String(v).trim()===''?'Not recorded':String(v)
const date=v=>v?new Date(v).toLocaleString('en-IE'):'Not recorded'
const Field=({label,value})=><div><small>{label}</small><strong>{shown(value)}</strong></div>
function CaseCard({row,onRefresh}){
  const [basis,setBasis]=useState(''),[details,setDetails]=useState(''),[reference,setReference]=useState(''),[confirmed,setConfirmed]=useState(false),[saving,setSaving]=useState(false),[message,setMessage]=useState('')
  async function resolve(){
    if(saving||row.status!=='open')return
    let payload
    try{payload=makeReconciliationResolution(row.id,{basis,details,reference,confirmed})}catch(error){setMessage(error.message);return}
    setSaving(true);setMessage('')
    try{
      const {data,error}=await supabase.rpc('data_centre_resolve_supplier_reconciliation',payload)
      if(error)throw Error('Request failed')
      if(readReconciliationOutcome('resolve',row.id,data)){onRefresh();return}
      setMessage(data.message||'Resolution requires further review.')
    }catch{setMessage('Resolution could not be confirmed. Refresh the queue before retrying.')}
    finally{setSaving(false)}
  }
  return <article className="dc-card">
    <div className="dc-card-heading"><div><h2>{shown(row.supplier)} · {shown(row.invoice_number)}</h2><p>{reconciliationCategories[row.category]||row.category}</p></div><strong>{row.status==='open'?(row.import_status==='extracted'?'Open — review required':'Open — import on hold'):'Resolved'}</strong></div>
    <div className="dc-values"><Field label="Invoice date" value={row.invoice_date}/><Field label="Xero total" value={row.invoice_total==null?'Not recorded':row.invoice_total+' '+shown(row.currency)}/><Field label="Opened" value={date(row.opened_at)}/><Field label="Source status" value={row.import_status}/></div>
    <p style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>{row.details}</p><p className="dc-footnote">Evidence: {shown(row.evidence_reference)} · {row.stage_id?'Linked to staged extraction':'Register-only case'}</p>
    {(row.possible_duplicate||row.needs_reconciliation)&&<p><strong>Xero register flags still require reconciliation.</strong></p>}
    {row.import_status==='extracted'&&<p className="dc-footnote">Existing posted purchase rows are not changed by this case.</p>}
    {row.status==='resolved'?<div className="dc-record"><strong>{resolutionBases[row.resolution_basis]||row.resolution_basis}</strong><p style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>{row.resolution_details}</p><p className="dc-footnote">Evidence: {shown(row.resolution_reference)} · {date(row.resolved_at)}</p></div>:<details className="dc-record"><summary>Record resolution</summary>
      <p className="dc-footnote">Only resolve once the original and current extracted values have been checked. If a staged value needs changing, create a corrected version in the Import queue first; keep this case open until the corrected version has been compared with the original. Resolution never edits an invoice, clears Xero flags, or posts purchases.</p>
      <label>Resolution<select value={basis} onChange={e=>{setBasis(e.target.value);setConfirmed(false)}} disabled={saving}><option value="">Select</option>{Object.entries(resolutionBases).map(([v,label])=><option key={v} value={v}>{label}</option>)}</select></label>
      <label>Resolution notes<textarea value={details} onChange={e=>{setDetails(e.target.value);setConfirmed(false)}} maxLength={2000} rows={3} disabled={saving}/></label>
      <label>Evidence reference (required)<input value={reference} onChange={e=>{setReference(e.target.value);setConfirmed(false)}} maxLength={400} disabled={saving} placeholder="Original invoice or reconciliation reference"/></label>
      <label style={{display:'block',margin:'8px 0'}}><input type="checkbox" checked={confirmed} disabled={saving} onChange={e=>setConfirmed(e.target.checked)}/> I verified this discrepancy is resolved and the current extraction (including any corrected revision) does not require further corrections.</label>
      <div className="dc-toolbar"><button type="button" disabled={saving||!basis||details.trim().length<10||!reference.trim()||!confirmed} onClick={resolve}>{saving?'Recording…':'Record resolution'}</button></div>
      {message&&<p role="status">{message}</p>}
    </details>}
  </article>
}
export default function SupplierReconciliation({documents,documentReady,initialTarget,onFormDone=()=>{}}){
  const [form,setForm]=useState(()=>({...emptyForm,documentId:initialTarget?.documentId||'',stageId:initialTarget?.stageId||null}))
  const [showForm,setShowForm]=useState(!!initialTarget),[docSearch,setDocSearch]=useState(''),[saving,setSaving]=useState(false),[message,setMessage]=useState('')
  const [status,setStatus]=useState('open'),[supplier,setSupplier]=useState(''),[page,setPage]=useState(1),[refresh,setRefresh]=useState(0),[result,setResult]=useState({key:'',state:'loading',rows:[],count:0})
  const request=useRef(null)
  const key=JSON.stringify([status,supplier,page,refresh])
  const loaded=result.key===key,loadState=loaded?result.state:'loading',count=loaded?result.count:0
  const selected=documents.find(d=>d.xero_invoice_id===form.documentId)
  const filteredDocuments=useMemo(()=>{
    const q=docSearch.trim().toLowerCase()
    return q?documents.filter(d=>[d.supplier,d.invoice_number,d.xero_invoice_id].some(v=>String(v||'').toLowerCase().includes(q))).slice(0,40):[]
  },[documents,docSearch])
  useEffect(()=>{
    let cancelled=false
    async function read(){
      try{
        let query=supabase.from('data_centre_supplier_reconciliation_queue').select(fieldList,{count:'exact'})
        if(status)query=query.eq('status',status)
        if(supplier.trim())query=query.ilike('supplier','%'+supplier.trim().replace(/[\\%_]/g,'\\$&')+'%')
        const {data,error,count}=await query.order('opened_at',{ascending:false}).order('id',{ascending:false}).range((page-1)*PAGE,page*PAGE-1)
        if(error||!Array.isArray(data)||!Number.isInteger(count))throw Error('Could not load cases')
        if(!cancelled)setResult({key,state:'ready',rows:data,count})
      }catch{if(!cancelled)setResult({key,state:'error',rows:[],count:0})}
    }
    const timer=setTimeout(read,supplier?250:0)
    return()=>{cancelled=true;clearTimeout(timer)}
  },[key,status,supplier,page])
  function setField(name,value){setForm(prev=>({...prev,[name]:value}));setMessage('')}
  function selectDoc(id){setForm(prev=>({...prev,documentId:id,stageId:prev.documentId===id?prev.stageId:null}));setMessage('')}
  function resetForm(){setForm(emptyForm);setDocSearch('');request.current=null;setShowForm(false);onFormDone()}
  async function openCase(){
    if(saving||!documentReady||!selected)return
    let payload
    try{
      const signature=JSON.stringify(form)
      if(request.current?.signature!==signature)request.current={signature,id:globalThis.crypto.randomUUID()}
      payload=makeReconciliationCase(form,request.current.id)
    }catch(error){setMessage(error.message||'Could not prepare case.');return}
    setSaving(true);setMessage('')
    try{
      const {data,error}=await supabase.rpc('data_centre_open_supplier_reconciliation',payload)
      if(error)throw Error('Request failed')
      if(readReconciliationOutcome('open',payload.p_case_id,data)){
        resetForm();setStatus('open');setSupplier('');setPage(1);setRefresh(n=>n+1);setMessage(data.status==='already_recorded'?'An equivalent case was already recorded.':'Discrepancy recorded. The invoice is held for review.');return
      }
      setMessage(data.message||'Case could not be recorded.')
    }catch{setMessage('The case could not be confirmed. Refresh the queue before retrying.')}
    finally{setSaving(false)}
  }
  return <div className="dc-card">
    <div className="dc-card-heading"><div><h2>Invoice reconciliation</h2><p>Record and resolve discrepancies without replacing source or financial records.</p></div></div>
    <p className="dc-footnote">Open cases prevent new staging, approval and posting for the invoice. Existing purchases and approvals remain in the history. Clearing a case does not override supplier-register flags or invoice validation.</p>
    <div className="dc-toolbar"><button type="button" disabled={saving} onClick={()=>{if(showForm)resetForm();else{setShowForm(true);setMessage('')}}}>{showForm?'Close form':'Record discrepancy'}</button><button type="button" onClick={()=>{setPage(1);setRefresh(n=>n+1)}}>Refresh cases</button></div>
    {message&&<p role="status">{message}</p>}
    {showForm&&<div className="dc-record">
      <h2>New reconciliation case</h2>
      {!documentReady?<p role="status">Wait for the supplier register to load.</p>:<>
        {selected?<div><strong>{shown(selected.supplier)} · {shown(selected.invoice_number)}</strong><p className="dc-footnote">{shown(selected.invoice_date)} · {form.stageId?'Staged extraction linked':'Register record'} </p><button type="button" disabled={saving} onClick={()=>selectDoc('')}>Change invoice</button></div>:<><label>Find supplier invoice<input value={docSearch} maxLength={160} onChange={e=>setDocSearch(e.target.value)} placeholder="Supplier name or invoice number" disabled={saving}/></label>
          {docSearch.trim()&&<div className="dc-filters"><label>Select invoice<select value="" onChange={e=>selectDoc(e.target.value)} disabled={saving}><option value="">Select ({filteredDocuments.length} results shown)</option>{filteredDocuments.map(d=><option key={d.xero_invoice_id} value={d.xero_invoice_id}>{shown(d.supplier)} · {shown(d.invoice_number)} · {shown(d.invoice_date)}</option>)}</select></label></div>}
        </>}
        <label>Issue type<select value={form.category} onChange={e=>setField('category',e.target.value)} disabled={saving}><option value="">Select</option>{Object.entries(reconciliationCategories).map(([v,label])=><option key={v} value={v}>{label}</option>)}</select></label>
        <label>Discrepancy details<textarea value={form.details} onChange={e=>setField('details',e.target.value)} maxLength={2000} rows={3} disabled={saving}/></label>
        <label>Evidence reference (optional)<input value={form.reference} onChange={e=>setField('reference',e.target.value)} maxLength={400} placeholder="Original invoice or source reference" disabled={saving}/></label>
        <div className="dc-toolbar"><button type="button" disabled={saving||!selected||!form.category||form.details.trim().length<10} onClick={openCase}>{saving?'Recording…':'Record case and hold invoice'}</button></div>
      </>}
    </div>}
    <div className="dc-filters"><label>Case status<select value={status} onChange={e=>{setStatus(e.target.value);setPage(1)}}><option value="open">Open</option><option value="resolved">Resolved</option><option value="">All</option></select></label><label>Supplier<input value={supplier} maxLength={120} onChange={e=>{setSupplier(e.target.value);setPage(1)}} placeholder="Supplier name"/></label></div>
    {loadState==='loading'?<p role="status">Loading reconciliation cases…</p>:loadState==='error'?<p role="alert">Could not load cases. Refresh to retry.</p>:<>
      <div className="dc-toolbar"><button type="button" disabled={page<=1} onClick={()=>setPage(p=>p-1)}>Previous</button><button type="button" disabled={page*PAGE>=count} onClick={()=>setPage(p=>p+1)}>Next</button><span>{count?((page-1)*PAGE+1)+'–'+Math.min(page*PAGE,count):'0'} of {count}</span></div>
      {result.rows.length?result.rows.map(row=><CaseCard key={row.id} row={row} onRefresh={()=>{setPage(1);setRefresh(n=>n+1)}}/>):<p className="dc-empty">No reconciliation cases match these filters.</p>}
    </>}
  </div>
}
