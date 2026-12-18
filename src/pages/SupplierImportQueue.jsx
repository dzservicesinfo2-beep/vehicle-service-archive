import { useEffect, useState } from 'react'
import { supabase } from '../lib/supabase'

const PAGE_SIZE=10
const shown=v=>v===null||v===undefined||String(v).trim()===''?'Not recorded':String(v)
function Field({label,value}){return <div><small>{label}</small><strong>{shown(value)}</strong></div>}
function money(value,currency){return value==null?'Not recorded':shown(value)+' '+shown(currency)}
function QueueInvoice({row}){
  const invoice=row.invoice_payload||{},assessment=row.server_assessment||{}
  const lines=Array.isArray(assessment.proposed_rows)?assessment.proposed_rows:[]
  return <article className="dc-card">
    <div className="dc-card-heading"><div><h2>{shown(invoice.supplier)}</h2><p>{shown(invoice.invoice_number)} · {shown(invoice.invoice_date)}</p></div><strong>Original verification pending</strong></div>
    <div className="dc-values">
      <Field label="Printed net" value={money(invoice.invoice_total_ex_vat,invoice.currency)}/>
      <Field label="Printed VAT" value={money(invoice.invoice_total_vat,invoice.currency)}/>
      <Field label="Printed gross" value={money(invoice.invoice_total_inc_vat,invoice.currency)}/>
      <Field label="Proposed part rows" value={lines.length}/>
      <Field label="Non-parts lines" value={assessment.non_part_lines}/>
      <Field label="Staged" value={row.staged_at?new Date(row.staged_at).toLocaleString('en-IE'):'Not recorded'}/>
    </div>
    <p className="dc-footnote">Source: {shown(invoice.source_file_name)} · Register ID: {row.xero_invoice_id}</p>
    <details><summary>Proposed purchase rows ({lines.length})</summary>
      {lines.map((part,i)=><div className="dc-record" key={part.source_line_ref||i}>
        <strong>{shown(part.part_name)}</strong>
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
    <details><summary>Original-document reference</summary><p className="dc-footnote">Source system: {shown(invoice.source_system)} · Document ID: {shown(invoice.source_document_id)}</p><p style={{overflowWrap:'anywhere'}} className="dc-footnote">Extracted file fingerprint: {row.source_sha256}</p><p className="dc-footnote">The original file has not been checked here. A fingerprint is not proof of verification.</p></details>
  </article>
}
export default function SupplierImportQueue(){
  const [page,setPage]=useState(1),[refresh,setRefresh]=useState(0),[filter,setFilter]=useState('')
  const [result,setResult]=useState({key:'',status:'loading',rows:[],count:0})
  const key=JSON.stringify([page,refresh,filter])
  const active=result.key===key
  const status=active?result.status:'loading'
  const total=active?result.count:0
  useEffect(()=>{
    let cancelled=false
    async function read(){
      try{
        let query=supabase.from('data_centre_supplier_import_staging').select('id,xero_invoice_id,source_sha256,invoice_payload,server_assessment,staged_at',{count:'exact'})
        if(filter.trim())query=query.ilike('invoice_payload->>supplier','%'+filter.trim().replace(/[\\%_]/g,'\\$&')+'%')
        const {data,error,count}=await query.order('staged_at',{ascending:false}).order('id',{ascending:false}).range((page-1)*PAGE_SIZE,page*PAGE_SIZE-1)
        if(error||!Array.isArray(data)||!Number.isInteger(count))throw Error('Queue unavailable')
        if(!cancelled)setResult({key,status:'ready',rows:data,count})
      }catch{if(!cancelled)setResult({key,status:'error',rows:[],count:0})}
    }
    const timer=setTimeout(read,filter?250:0)
    return()=>{cancelled=true;clearTimeout(timer)}
  },[key,page,filter])
  return <div className="dc-card">
    <div className="dc-card-heading"><div><h2>Supplier import queue</h2><p>Server-checked invoices awaiting review of original documents.</p></div></div>
    <p className="dc-footnote">Entries are staged only. Purchase prices, completed import status and sale links are unchanged. Approval and final import are not yet available.</p>
    <div className="dc-filters"><label>Filter by supplier<input value={filter} maxLength={120} onChange={e=>{setFilter(e.target.value);setPage(1)}} placeholder="Supplier name"/></label></div>
    <div className="dc-toolbar"><button type="button" onClick={()=>{setFilter('');setPage(1);setRefresh(n=>n+1)}}>Reset and refresh</button></div>
    {status==='loading'?<p role="status">Loading private queue…</p>:status==='error'?<p role="alert">Could not load the queue. Refresh to retry.</p>:<>
      <div className="dc-toolbar"><button type="button" disabled={page<=1} onClick={()=>setPage(p=>p-1)}>Previous</button><button type="button" disabled={page*PAGE_SIZE>=total} onClick={()=>setPage(p=>p+1)}>Next</button><span>{total?((page-1)*PAGE_SIZE+1)+'–'+Math.min(page*PAGE_SIZE,total):'0'} of {total}</span></div>
      {result.rows.length?result.rows.map(row=><QueueInvoice key={row.id} row={row}/>):<p className="dc-empty">{filter?'No staged invoices match this supplier.':'No invoices are staged yet.'}</p>}
    </>}
  </div>
}
