import { useEffect, useRef, useState } from 'react'
import { supabase } from '../lib/supabase'
import { reconciliationCategories } from '../lib/supplierReconciliation'
import { revisionCaseCategories, parseSupplierRevision, summarizeRevision, makeRevisionRequest, readRevisionOutcome } from '../lib/supplierImportRevision'

export default function SupplierRevisionForm({row,cases,onRevised}){
  const eligible=(cases||[]).filter(c=>revisionCaseCategories.has(c.category))
  const [caseId,setCaseId]=useState(eligible.length===1?eligible[0].id:''),[candidate,setCandidate]=useState(null),[fileName,setFileName]=useState(''),[note,setNote]=useState(''),[reference,setReference]=useState(''),[confirmed,setConfirmed]=useState(false),[reading,setReading]=useState(false),[working,setWorking]=useState(false),[message,setMessage]=useState(''),[issues,setIssues]=useState([])
  const requestId=useRef(0)
  useEffect(()=>()=>{requestId.current++},[])
  const changes=summarizeRevision(row.invoice_payload,candidate)
  async function pick(event){
    const id=++requestId.current,file=event.target.files?.[0]
    setCandidate(null);setFileName('');setConfirmed(false);setMessage('');setIssues([]);setReading(false)
    if(!file)return
    if(file.size>240000){setMessage('Select a single corrected extraction JSON file under 240 KB.');return}
    setReading(true)
    try{
      const data=parseSupplierRevision(await file.text(),row.invoice_payload)
      if(id===requestId.current){setCandidate(data);setFileName(file.name);setMessage('Corrected extraction selected. Review the differences and record the evidence.')}
    }catch(error){if(id===requestId.current)setMessage(error.message||'Unable to read corrected extraction.')}
    finally{if(id===requestId.current)setReading(false)}
  }
  async function save(){
    if(working||reading||!candidate||!eligible.some(c=>c.id===caseId))return
    let payload
    try{payload=makeRevisionRequest(row.id,caseId,candidate,note,reference,confirmed)}catch(error){setMessage(error.message);return}
    setWorking(true);setMessage('');setIssues([])
    try{
      const {data,error}=await supabase.rpc('data_centre_revise_supplier_invoice',payload)
      if(error)throw Error('Request failed')
      if(readRevisionOutcome(row.id,data)){onRevised(data);return}
      setMessage(data.message||'Corrected extraction requires review.')
      setIssues(Array.isArray(data.issues)?data.issues:[])
    }catch{setMessage('Replacement could not be confirmed. Refresh revision history before retrying.')}
    finally{setWorking(false);setConfirmed(false)}
  }
  if(!eligible.length)return <p className="dc-footnote">For a data correction, record an open extraction-related reconciliation case first.</p>
  return <details className="dc-record">
    <summary>Stage corrected extraction</summary>
    <p>Upload a corrected structured JSON for the same original document. The earlier extraction and approval remain in history, and only the new revision can be reviewed and posted. Open reconciliation cases remain on hold.</p>
    <label>Open correction case<select value={caseId} onChange={e=>{setCaseId(e.target.value);setConfirmed(false)}} disabled={working}><option value="">Select</option>{eligible.map(c=><option key={c.id} value={c.id}>{reconciliationCategories[c.category]||c.category} · {(c.details||'').slice(0,90)}</option>)}</select></label>
    <label>Corrected extraction (single invoice JSON)<input type="file" accept=".json,application/json" onChange={pick} disabled={working}/></label>
    {reading&&<p role="status">Reading corrected extraction…</p>}
    {candidate&&<div className="dc-record"><strong>{fileName}</strong><p>{changes.added} lines added · {changes.removed} removed · {changes.changed} changed</p>{changes.invoiceFields.length>0&&<p>Invoice fields changed: {changes.invoiceFields.map(v=>v.replaceAll('_',' ')).join(', ')}</p>}<p className="dc-footnote">The original file itself has not been verified by this step. The new version must be compared with the original after staging.</p></div>}
    <label>Correction explanation<textarea value={note} maxLength={2000} rows={3} disabled={working} onChange={e=>{setNote(e.target.value);setConfirmed(false)}}/></label>
    <label>Evidence reference (required)<input value={reference} maxLength={400} disabled={working} onChange={e=>{setReference(e.target.value);setConfirmed(false)}} placeholder="Original invoice or correction reference"/></label>
    <label style={{display:'block',margin:'8px 0'}}><input type="checkbox" checked={confirmed} disabled={working} onChange={e=>setConfirmed(e.target.checked)}/> Create a new revision. I understand the previous version will no longer be eligible for posting.</label>
    <div className="dc-toolbar"><button type="button" disabled={working||reading||!candidate||!caseId||note.trim().length<10||!reference.trim()||!confirmed} onClick={save}>{working?'Checking replacement…':'Stage corrected version'}</button></div>
    {message&&<p role="status">{message}</p>}
    {issues.length>0&&<ul>{issues.map((item,i)=><li key={i}>{item.line_ref?item.line_ref+' · ':''}{item.message}</li>)}</ul>}
  </details>
}
