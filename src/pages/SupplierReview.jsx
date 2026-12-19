import { useEffect, useMemo, useState } from 'react'
import { supabase } from '../lib/supabase'
import SupplierImportValidation from './SupplierImportValidation'
import SupplierImportQueue from './SupplierImportQueue'
import SupplierReconciliation from './SupplierReconciliation'
import SupplierImportMonitor from './SupplierImportMonitor'
import SupplierMonthlySync from './SupplierMonthlySync'
import SupplierOriginalWorklist from './SupplierOriginalWorklist'
import { proposePartMatches } from '../lib/partMatchCandidates'
import { candidateStatuses, documentStatuses, documentMonth, documentSummary, supplierOptions, monthOptions, filterSupplierDocuments, candidateSummary, filterCandidateReviews, reviewPage } from '../lib/supplierReviewModel'

const documentFilters={supplier:'',month:'',status:'',search:''}
const matchFilters={supplier:'',status:'',registration:'',search:''}
const documentFields='xero_invoice_id,invoice_number,supplier,invoice_date,currency,invoice_total,xero_status,has_attachment,hubdoc_url,possible_duplicate,import_status,original_reference,last_checked_at,needs_reconciliation'
const purchaseFields='id,invoice_number,purchase_date,registration,make,model,vehicle_year,part_name,original_description,supplier,quantity,unit_cost_inc_vat,unit_cost_ex_vat,recommended_retail,retail_vat_included,currency,vehicle_match_status,document_kind,source_system,source_document_id,source_line_ref,supplier_register_id,supplier_part_number,supplier_import_stage_id'
const saleFields='id,invoice_number,sale_date,registration,make,model,vehicle_year,part_name,original_description,quantity,unit_sold_ex_vat,unit_sold_inc_vat,currency,vehicle_match_status,document_kind,source_line_ref'
async function fetchRows(table,fields,order,secondOrder){
  const out=[]
  for(let offset=0;;offset+=500){
    let query=supabase.from(table).select(fields).order(order,{ascending:true})
    if(secondOrder)query=query.order(secondOrder,{ascending:true})
    const {data,error}=await query.range(offset,offset+499)
    if(error)throw error
    if(!Array.isArray(data))throw new Error('Invalid review response')
    out.push(...data)
    if(data.length<500)return out
  }
}
function readable(v){
  return String(v??'').trim().replace(/_/g,' ')||'Not recorded'
}
function shown(v){
  return v===null||v===undefined||String(v).trim()===''?'—':String(v)
}
function fmtMoney(value,currency){
  if(value==null||value===''||!Number.isFinite(Number(value)))return '—'
  if(!/^[A-Z]{3}$/.test(String(currency||'')))return Number(value).toFixed(2)+' (currency not recorded)'
  try{return new Intl.NumberFormat('en-IE',{style:'currency',currency}).format(Number(value))}catch{return Number(value).toFixed(2)+' '+currency}
}
function displayDate(value){
  return documentMonth(value)?new Date(value+'T00:00:00Z').toLocaleDateString('en-IE',{timeZone:'UTC'}):'Date not recorded'
}
function Field({label,value}){
  return <div><small>{label}</small><strong>{value}</strong></div>
}
function Choice({label,value,options,onChange}){
  return <label>{label}<select value={value} onChange={e=>onChange(e.target.value)}><option value="">All</option>{options.map(item=><option key={item.value} value={item.value}>{item.label}</option>)}</select></label>
}
const choices=values=>values.map(value=>({value,label:value}))
function Pager({page,total,onChange}){
  return <div className="dc-toolbar" aria-label="Review pages">
    <button type="button" disabled={page.page<=1} onClick={()=>onChange(page.page-1)}>Previous</button>
    <button type="button" disabled={page.page>=page.pageCount} onClick={()=>onChange(page.page+1)}>Next</button>
    <span>{page.from}–{page.to} of {total} · Page {page.page}/{page.pageCount}</span>
  </div>
}
function DocumentCard({row,numberOfLines,onReport}){
  return <article className="dc-card">
    <div className="dc-card-heading"><div><h2>{row.supplier||'Supplier not recorded'}</h2><p>{row.invoice_number?'Invoice '+row.invoice_number:'Invoice number not recorded'} · {displayDate(row.invoice_date)}</p></div><strong>{documentStatuses[row.import_status]||readable(row.import_status)}</strong></div>
    <div className="dc-values"><Field label="Recorded invoice total (Xero)" value={fmtMoney(row.invoice_total,row.currency)}/><Field label="Xero status" value={readable(row.xero_status)}/><Field label="Original attachment" value={row.has_attachment?'Reported in Xero':'Not reported'}/><Field label="Imported part lines with matching Xero ID" value={numberOfLines}/></div>
    <div className="dc-record">
      <div className="dc-meta"><span>{row.hubdoc_url?'Hubdoc link recorded':'No Hubdoc link recorded'}</span><span>{row.original_reference?'Reference: '+row.original_reference:''}</span></div>
      {row.possible_duplicate&&<p><strong>Possible duplicate — retain until original invoice is checked.</strong></p>}
      {row.needs_reconciliation&&<p><strong>Changed metadata — reconcile with the original before importing.</strong></p>}
      {(row.import_status==='awaiting_original'||row.import_status==='review')&&<p className="dc-footnote">Metadata only. Original invoice contents are not verified here.</p>}
      <div className="dc-toolbar"><button type="button" onClick={()=>onReport(row.xero_invoice_id,null)}>Record discrepancy</button></div>
      <details><summary>Record details</summary><p className="dc-footnote">Xero record ID: {row.xero_invoice_id}</p><p className="dc-footnote">Last metadata check: {row.last_checked_at?new Date(row.last_checked_at).toLocaleString('en-IE'):'Not recorded'}</p></details>
    </div>
  </article>
}
function SaleCard({sale,candidate,link}){
  if(!sale)return <p className="dc-footnote">Sale record is unavailable.</p>
  return <div className="dc-record">
    <strong>{sale.part_name}</strong>
    <div className="dc-meta"><span>{sale.invoice_number?'Sales invoice '+sale.invoice_number:'Sales invoice not recorded'} · {displayDate(sale.sale_date)}</span><span>{shown(sale.registration)} · {[sale.make,sale.model,sale.vehicle_year].filter(Boolean).join(' ')||'Vehicle not recorded'}</span></div>
    <div className="dc-values"><Field label="Sold quantity" value={shown(sale.quantity)}/><Field label="Sold unit price excl. VAT" value={fmtMoney(sale.unit_sold_ex_vat,sale.currency)}/><Field label="Sold unit price incl. VAT" value={fmtMoney(sale.unit_sold_inc_vat,sale.currency)}/>{candidate&&<><Field label="Days after purchase" value={candidate.days_after_purchase}/><Field label="Quantity comparison" value={candidate.quantity_agrees?'Agrees':'Differs'}/></>}{link&&<><Field label="Link method" value={readable(link.match_method)}/><Field label="Linked quantity" value={shown(link.matched_quantity)}/></>}</div>
    {sale.original_description&&<p className="dc-footnote">Original sales description: {sale.original_description}</p>}
    {sale.source_line_ref&&<p className="dc-footnote">Source line: {sale.source_line_ref}</p>}
  </div>
}
function CandidateCard({purchase,review,salesById,links}){
  return <article className="dc-card">
    <div className="dc-card-heading"><div><h2>{purchase.part_name}</h2><p>{purchase.supplier||'Supplier not recorded'} · {purchase.invoice_number?'Supplier invoice '+purchase.invoice_number:'Invoice number not recorded'} · {displayDate(purchase.purchase_date)}</p></div><strong>{candidateStatuses[review.status]||readable(review.status)}</strong></div>
    <div className="dc-meta"><span>{shown(purchase.registration)} · {[purchase.make,purchase.model,purchase.vehicle_year].filter(Boolean).join(' ')||'Vehicle not recorded'}</span><span>{readable(purchase.document_kind)}</span></div>
    <div className="dc-values"><Field label="Purchased quantity" value={shown(purchase.quantity)}/><Field label="Purchase unit cost incl. VAT" value={fmtMoney(purchase.unit_cost_inc_vat,purchase.currency)}/><Field label="Purchase unit cost excl. VAT" value={fmtMoney(purchase.unit_cost_ex_vat,purchase.currency)}/><Field label={'Recommended retail / unit'+(purchase.retail_vat_included===true?' incl. VAT':purchase.retail_vat_included===false?' excl. VAT':' (VAT basis unknown)')} value={fmtMoney(purchase.recommended_retail,purchase.currency)}/></div>
    {purchase.supplier_part_number&&<p className="dc-footnote">Supplier part number: {purchase.supplier_part_number}</p>}{purchase.original_description&&<p className="dc-footnote">Original purchase description: {purchase.original_description}</p>}
    {purchase.source_line_ref&&<p className="dc-footnote">Source: {purchase.source_system||'Not recorded'} · {purchase.source_line_ref}</p>}
    {review.status==='insufficient_evidence'&&<p className="dc-footnote">Registration, part identity, date, quantity or vehicle/invoice evidence is insufficient for a proposed link.</p>}
    {review.status==='no_candidate'&&<p className="dc-footnote">No eligible sale found in the selected date window. This does not mean the part was never sold.</p>}
    {review.status==='ambiguous'&&<p className="dc-footnote">More than one purchase or sale could be associated. Review the original documents before deciding.</p>}
    {review.candidates.length>0&&<details open={review.candidates.length===1}><summary>Proposed sales references ({review.candidates.length})</summary>{review.candidates.map(candidate=><SaleCard key={candidate.sale_id} sale={salesById.get(candidate.sale_id)} candidate={candidate}/>)}</details>}
    {links.length>0&&<details><summary>Existing recorded links ({links.length})</summary>{links.map(link=><SaleCard key={link.sale_id} sale={salesById.get(link.sale_id)} link={link}/>)}</details>}
  </article>
}

export default function SupplierReview({active}){
  const [view,setView]=useState('monitor')
  const [reconciliationTarget,setReconciliationTarget]=useState(null)
  const [documents,setDocuments]=useState([])
  const [parts,setParts]=useState({purchases:[],sales:[],matches:[]})
  const [documentState,setDocumentState]=useState('loading')
  const [partsState,setPartsState]=useState('loading')
  const [refresh,setRefresh]=useState(0)
  const [df,setDf]=useState(documentFilters)
  const [mf,setMf]=useState(matchFilters)
  const [docPage,setDocPage]=useState(1)
  const [matchPage,setMatchPage]=useState(1)
  const [windowDays,setWindowDays]=useState(30)
  useEffect(()=>{
    if(!active)return
    let alive=true
    async function readDocuments(){
      try{
        const data=await fetchRows('data_centre_supplier_documents',documentFields,'xero_invoice_id')
        if(alive){setDocuments(data);setDocumentState('ready')}
      }catch{if(alive)setDocumentState('error')}
    }
    async function readParts(){
      try{
        const [purchases,sales,matches]=await Promise.all([
          fetchRows('data_centre_part_purchases',purchaseFields,'id'),
          fetchRows('data_centre_part_sales',saleFields,'id'),
          fetchRows('data_centre_part_matches','purchase_id,sale_id,matched_quantity,match_method','purchase_id','sale_id')
        ])
        if(alive){setParts({purchases,sales,matches});setPartsState('ready')}
      }catch{if(alive)setPartsState('error')}
    }
    readDocuments();readParts()
    return()=>{alive=false}
  },[active,refresh])
  const summaries=useMemo(()=>documentSummary(documents),[documents])
  const supplierList=useMemo(()=>choices(supplierOptions(documents)),[documents])
  const months=useMemo(()=>[...choices(monthOptions(documents)),{value:'unknown',label:'Date not recorded'}],[documents])
  const docs=useMemo(()=>filterSupplierDocuments(documents,df),[documents,df])
  const docPager=reviewPage(docs,docPage,25)
  const documentLines=useMemo(()=>{
    const counts=new Map()
    const ids=new Set(documents.map(d=>String(d.xero_invoice_id)))
    for(const p of parts.purchases){const id=String(p.supplier_register_id||p.source_document_id||'');if(ids.has(id))counts.set(id,(counts.get(id)||0)+1)}
    return counts
  },[documents,parts.purchases])
  const reviews=useMemo(()=>proposePartMatches(parts.purchases,parts.sales,parts.matches,windowDays),[parts,windowDays])
  const reviewCounts=useMemo(()=>candidateSummary(reviews,parts.sales,parts.matches),[reviews,parts])
  const visibleReviews=useMemo(()=>filterCandidateReviews(reviews,parts.purchases,mf),[reviews,parts.purchases,mf])
  const matchPager=reviewPage(visibleReviews,matchPage,25)
  const purchasesById=useMemo(()=>new Map(parts.purchases.map(p=>[p.id,p])),[parts.purchases])
  const salesById=useMemo(()=>new Map(parts.sales.map(s=>[s.id,s])),[parts.sales])
  const linksByPurchase=useMemo(()=>{
    const out=new Map()
    for(const link of parts.matches){const list=out.get(link.purchase_id)||[];list.push(link);out.set(link.purchase_id,list)}
    return out
  },[parts.matches])
  const purchaseSuppliers=useMemo(()=>choices(supplierOptions(parts.purchases)),[parts.purchases])
  function setDocumentFilter(field,value){setDf(prev=>({...prev,[field]:value}));setDocPage(1)}
  function setMatchFilter(field,value){setMf(prev=>({...prev,[field]:value}));setMatchPage(1)}
  function reportCase(documentId,stageId){setReconciliationTarget({documentId,stageId});setView('reconciliation')}
  function reload(){setDocumentState('loading');setPartsState('loading');setRefresh(n=>n+1)}
  if(!active)return null
  return <section aria-label="Supplier invoice review" className="dc-workspace" style={{padding:0}}>
    <div className="dc-card-heading"><div><h2>Supplier invoice review</h2><p>Review metadata and candidate links before importing or confirming parts.</p></div><div className="dc-toolbar"><button type="button" onClick={reload}>Refresh records</button></div></div>
    <div className="dc-tabs"><button type="button" aria-pressed={view==='monitor'} onClick={()=>setView('monitor')}>Monthly monitor</button><button type="button" aria-pressed={view==='monthlySync'} onClick={()=>setView('monthlySync')}>Sync preview</button><button type="button" aria-pressed={view==='originals'} onClick={()=>setView('originals')}>Original batches</button><button type="button" aria-pressed={view==='documents'} onClick={()=>setView('documents')}>Invoice register</button><button type="button" aria-pressed={view==='matches'} onClick={()=>setView('matches')}>Part matching</button><button type="button" aria-pressed={view==='validation'} onClick={()=>setView('validation')}>Import validation</button><button type="button" aria-pressed={view==='queue'} onClick={()=>setView('queue')}>Import queue</button><button type="button" aria-pressed={view==='reconciliation'} onClick={()=>{setReconciliationTarget(null);setView('reconciliation')}}>Reconciliation</button></div>
    {view==='monitor'?<SupplierImportMonitor refreshKey={refresh} onReport={reportCase} onQueue={()=>setView('queue')}/>:view==='monthlySync'?<SupplierMonthlySync refreshKey={refresh}/>:view==='originals'?<SupplierOriginalWorklist refreshKey={refresh}/>:view==='documents'?<>
      {documentState==='loading'?<p role="status">Loading supplier documents…</p>:documentState==='error'?<p role="alert">Could not load supplier documents. Refresh records to retry.</p>:<>
        <div className="dc-values">
          <Field label="Supplier document records" value={summaries.total}/>
          <Field label="Awaiting original" value={summaries.awaitingOriginal}/>
          <Field label="Marked for review" value={summaries.markedReview}/>
          <Field label="Possible duplicate records" value={summaries.possibleDuplicates}/>
          <Field label="Attachments reported by Xero" value={summaries.attachmentReported}/>
          <Field label="Metadata reconciliation needed" value={summaries.needsReconciliation}/>
        </div>
        <p className="dc-footnote">These are imported Xero document records, not confirmed unique supplier invoices. Attachment indicators do not mean the original files were downloaded. Nothing is deleted or marked verified in this view.</p>
        <div className="dc-filters">
          <Choice label="Supplier" value={df.supplier} options={supplierList} onChange={v=>setDocumentFilter('supplier',v)}/>
          <Choice label="Invoice month" value={df.month} options={months} onChange={v=>setDocumentFilter('month',v)}/>
          <Choice label="Review status" value={df.status} options={[{value:'awaiting_original',label:'Awaiting original'},{value:'review',label:'Marked for review'},{value:'possible_duplicate',label:'Possible duplicate'},{value:'needs_reconciliation',label:'Metadata reconciliation'},{value:'no_attachment',label:'No attachment reported'}]} onChange={v=>setDocumentFilter('status',v)}/>
          <label>Search reference<input value={df.search} onChange={e=>setDocumentFilter('search',e.target.value)} placeholder="Invoice number or supplier"/></label>
        </div>
        <div className="dc-toolbar"><button type="button" onClick={()=>{setDf(documentFilters);setDocPage(1)}}>Clear filters</button><span>{docs.length} matching records</span></div>
        {docs.length===0?<p className="dc-empty">No supplier records match these filters.</p>:<><Pager page={docPager} total={docs.length} onChange={setDocPage}/>{docPager.rows.map(row=><DocumentCard key={row.xero_invoice_id} row={row} onReport={reportCase} numberOfLines={partsState==='ready'?documentLines.get(String(row.xero_invoice_id))||0:'—'}/>)}<Pager page={docPager} total={docs.length} onChange={setDocPage}/></>}
      </>}
    </>:view==='matches'?<>
      {partsState==='loading'?<p role="status">Loading purchase and sale lines…</p>:partsState==='error'?<p role="alert">Could not load part records. Refresh records to retry.</p>:<>
        <div className="dc-values">
          <Field label="Imported purchase lines" value={parts.purchases.length}/>
          <Field label="Imported sales lines" value={parts.sales.length}/>
          <Field label="Purchases with proposed matches" value={reviewCounts.proposedPurchases}/>
          <Field label="Sales with recorded links" value={reviewCounts.salesWithLink}/>
          <Field label="Ambiguous purchases" value={reviewCounts.counts.ambiguous}/>
          <Field label="Insufficient evidence" value={reviewCounts.counts.insufficient_evidence}/>
        </div>
        <p className="dc-footnote">Candidates require matching registration and normalised part name, valid dates and quantities, and no conflicting vehicle details. A candidate is not confirmation of fitment or purchase-to-sale linkage. No links are written from this screen.</p>
        <div className="dc-filters">
          <Choice label="Supplier" value={mf.supplier} options={purchaseSuppliers} onChange={v=>setMatchFilter('supplier',v)}/>
          <Choice label="Match status" value={mf.status} options={Object.entries(candidateStatuses).map(([value,label])=>({value,label}))} onChange={v=>setMatchFilter('status',v)}/>
          <label>Maximum days after purchase<select value={windowDays} onChange={e=>{setWindowDays(Number(e.target.value));setMatchPage(1)}}>{[7,14,30,60,90].map(days=><option key={days} value={days}>{days} days</option>)}</select></label>
          <label>Registration<input value={mf.registration} onChange={e=>setMatchFilter('registration',e.target.value)} placeholder="Vehicle reg"/></label>
          <label>Search purchase<input value={mf.search} onChange={e=>setMatchFilter('search',e.target.value)} placeholder="Part, vehicle or invoice"/></label>
        </div>
        <div className="dc-toolbar"><button type="button" onClick={()=>{setMf(matchFilters);setWindowDays(30);setMatchPage(1)}}>Clear filters</button><span>{visibleReviews.length} matching purchase lines</span></div>
        {visibleReviews.length===0?<p className="dc-empty">{parts.purchases.length?'No purchases match these filters.':'No purchase lines have been imported yet.'}</p>:<><Pager page={matchPager} total={visibleReviews.length} onChange={setMatchPage}/>{matchPager.rows.map(review=><CandidateCard key={review.purchase_id} review={review} purchase={purchasesById.get(review.purchase_id)} salesById={salesById} links={linksByPurchase.get(review.purchase_id)||[]}/>)}<Pager page={matchPager} total={visibleReviews.length} onChange={setMatchPage}/></>}
      </>}
    </>:view==='queue'?<SupplierImportQueue onPosted={reload} onReport={reportCase}/>:view==='reconciliation'?<SupplierReconciliation documents={documents} documentReady={documentState==='ready'} initialTarget={reconciliationTarget} onFormDone={()=>setReconciliationTarget(null)}/>:<SupplierImportValidation documents={documents} purchases={parts.purchases} contextReady={documentState==='ready'&&partsState==='ready'}/>}
  </section>
}
