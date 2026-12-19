import { useEffect, useMemo, useState } from 'react'
import { supabase } from '../lib/supabase'
import { optionValues, buildLabourRows, buildPartsRows, groupRows, indexLabourStandards, findLabourStandard } from '../lib/dataCentreModel'
import SupplierReview from './SupplierReview'
import './DataCentre.css'

const empty = { make: '', model: '', year: '', search: '', customer: '', registration: '' }
const emptyPricingRows=[]
const fmt = (v, currency = 'EUR') => v == null ? '—' : new Intl.NumberFormat('en-IE', {style:'currency',currency}).format(Number(v))
const hours = v => v == null ? '—' : Number(v).toLocaleString('en-IE', {maximumFractionDigits:4}) + ' h'
const date = v => v ? new Date(v+'T00:00:00Z').toLocaleDateString('en-IE',{timeZone:'UTC'}) : 'Date not recorded'
async function allRows(table, order='id') {
  const out=[]
  for(let offset=0;;offset+=500) {
    let query=supabase.from(table).select('*').order(order,{ascending:true})
    if(table==='data_centre_part_matches') query=query.order('sale_id',{ascending:true})
    const {data,error}=await query.range(offset,offset+499)
    if(error) throw error
    out.push(...(data||[]))
    if(!data||data.length<500) return out
  }
}
function Filter({label,value,options,onChange}) {
  return <label>{label}<select value={value} onChange={e=>onChange(e.target.value)}><option value="">All</option>{options.map(v=><option key={v} value={v}>{v}</option>)}</select></label>
}
function StandardHours({row,index}) {
  const standard=findLabourStandard(row,index)
  if(!standard) return null
  return <div className="dc-values"><div><small>Owner-approved standard{standard.vehicle_year?' · '+standard.vehicle_year:' · Model-wide'}</small><strong>{hours(standard.standard_hours)}</strong><small>Approved {date(standard.approved_on)}</small></div></div>
}

// The estimate is a temporary calculation; historical records are never edited.
function estimateNumber(value, max, allowZero=false) {
  if(value==null||String(value).trim()==='')return null
  if(!/^(?:\d+(?:\.\d{0,4})?|\.\d{1,4})$/.test(String(value).trim()))return null
  const n=Number(value)
  return Number.isFinite(n)&&n<=max&&(allowZero?n>=0:n>0)?n:null
}
function estimateLineCents(line) {
  const q=estimateNumber(line.quantity,10000),p=estimateNumber(line.price,100000,true)
  if(q===null||p===null||!String(line.description||'').trim())return null
  // Scale decimal inputs to integers before multiplying, so half cents round consistently.
  const units=v=>BigInt(Math.round(v*10000))
  return Number((units(q)*units(p)+500000n)/1000000n)
}
function estimateTotals(lines,vatRate) {
  const amounts=lines.map(estimateLineCents)
  if(!lines.length||amounts.some(v=>v===null))return null
  const subtotalCents=amounts.reduce((a,b)=>a+b,0)
  const vat=estimateNumber(vatRate,100,true)
  const vatCents=vat===null?null:Number((BigInt(subtotalCents)*BigInt(Math.round(vat*10000))+500000n)/1000000n)
  return {subtotalCents,vatCents,totalCents:vatCents===null?null:subtotalCents+vatCents}
}
function estimateSource(row,kind) {
  if(!row||row.currency!=='EUR'||row.vehicle_match_status==='conflict'||row.vehicle_match_status==='unassigned'||!row.make||!row.model)return null
  const quantity=kind==='labour'?estimateNumber(row.billed_hours,10000):1
  const price=estimateNumber(kind==='labour'?row.hourly_rate:row.unit_sold_ex_vat,100000)
  if(quantity===null||price===null)return null
  // Do not turn a flat charge, discount or inconsistent historical row into an hourly quote.
  if(kind==='labour'&&(estimateNumber(row.charge_ex_vat,1000000000)===null||Math.abs(quantity*price-Number(row.charge_ex_vat))>0.011))return null
  const description=kind==='labour'?row.label:row.part_name
  if(!String(description||'').trim())return null
  return {id:kind+':'+row.id,kind,description,quantity:String(quantity),price:String(price),source:[row.make,row.model,row.vehicle_year,row.invoice_number?'Invoice '+row.invoice_number:null,row.invoice_date||row.sale_date].filter(Boolean).join(' · ')}
}


// Export only invoice-entry values. No supplier costs, source references or VAT-inclusive prices.
// Treat descriptions as spreadsheet text even when manually entered or imported from old invoices.
function spreadsheetDescription(value) {
  const clean=String(value??'').replace(/[\u0000-\u001f\u007f-\u009f]/g,' ').replace(/\s+/g,' ').trim()
  return /^[=+\-@]/.test(clean.normalize('NFKC').trimStart())?"'"+clean:clean
}
function delimitedCell(value,delimiter) {
  const text=String(value)
  return text.includes(delimiter)||text.includes('"')?'"'+text.replace(/"/g,'""')+'"':text
}
function invoiceEntryRows(lines,kind='all') {
  if(!['all','labour','parts'].includes(kind))return null
  if(!lines.length||lines.some(line=>!['labour','parts'].includes(line.kind)||estimateLineCents(line)===null||!spreadsheetDescription(line.description)))return null
  const chosen=lines.filter(line=>kind==='all'||line.kind===kind)
  if(!chosen.length)return null
  return chosen.map(line=>({
    type:line.kind==='labour'?'Labour':'Part',
    description:spreadsheetDescription(line.description),
    quantity:String(Number(line.quantity)),
    unitPrice:Number(line.price).toFixed(4).replace(/(\.\d{2})0+$/,'$1').replace(/(\.\d{3})0$/,'$1'),
    linePrice:(estimateLineCents(line)/100).toFixed(2)
  }))
}
function invoiceEntriesText(lines,kind) {
  const rows=invoiceEntryRows(lines,kind)
  if(!rows)return null
  return rows.map(row=>[row.description,row.quantity,row.unitPrice].map(v=>delimitedCell(v,'\t')).join('\t')).join('\n')
}
function invoiceEntriesCsv(lines) {
  const rows=invoiceEntryRows(lines)
  if(!rows)return null
  return '\uFEFF'+[['Type','Description','Hours or quantity','Unit price excl. VAT (EUR)','Line excl. VAT (EUR)'],...rows.map(row=>[row.type,row.description,row.quantity,row.unitPrice,row.linePrice])].map(row=>row.map(v=>delimitedCell(v,',')).join(',')).join('\r\n')+'\r\n'
}

function EstimateExport({lines}) {
  const [feedback,setFeedback]=useState('')
  const [fallbackKind,setFallbackKind]=useState('')
  const all=invoiceEntryRows(lines)
  const labour=all&&all.some(row=>row.type==='Labour')
  const parts=all&&all.some(row=>row.type==='Part')
  async function copy(kind) {
    const content=invoiceEntriesText(lines,kind)
    if(!content)return
    setFeedback('');setFallbackKind('')
    try {
      await navigator.clipboard.writeText(content)
      setFeedback((kind==='labour'?'Labour':'Parts')+' entries copied.')
    }catch{
      setFallbackKind(kind)
      setFeedback('Clipboard access is unavailable. Select and copy the entries below, or download the CSV.')
    }
  }
  function download() {
    const content=invoiceEntriesCsv(lines)
    if(!content)return
    let url
    try {
      url=URL.createObjectURL(new Blob([content],{type:'text/csv;charset=utf-8'}))
      const anchor=document.createElement('a')
      anchor.href=url;anchor.download='DZ_Services_Repair_Estimate_Entries.csv'
      document.body.appendChild(anchor)
      try{anchor.click()}finally{anchor.remove()}
      setFeedback('CSV download requested.');setFallbackKind('')
    }catch{
      setFeedback('CSV download could not start. Use the copy options instead.')
    }finally{if(url)setTimeout(()=>URL.revokeObjectURL(url),1000)}
  }
  const fallback=fallbackKind?invoiceEntriesText(lines,fallbackKind):null
  return <section className="dc-record" aria-label="Export estimate">
    <strong>Invoice entries</strong>
    <p className="dc-footnote">Copy labour or parts separately as three columns: description, hours / quantity, unit price excl. VAT. The CSV also includes item type and line subtotal. Your invoice spreadsheet calculates VAT separately; no invoice is issued here.</p>
    <div className="dc-toolbar">
      <button type="button" disabled={!labour} onClick={()=>copy('labour')}>Copy labour entries</button>
      <button type="button" disabled={!parts} onClick={()=>copy('parts')}>Copy parts entries</button>
      <button type="button" disabled={!all} onClick={download}>Download CSV</button>
    </div>
    {!all&&<p className="dc-footnote">Complete all estimate lines before exporting.</p>}
    {feedback&&<p role="status">{feedback}</p>}
    {fallback&&<div className="dc-filters"><label>Invoice entries to copy<textarea style={{width:'100%',boxSizing:'border-box',font:'inherit'}} readOnly rows={Math.min(10,Math.max(3,lines.length))} value={fallback} onFocus={e=>e.target.select()}/></label></div>}
  </section>
}


// Incomplete values are intentionally retained in drafts, not treated as invoice entries.
function estimateDraftPayload(lines,vehicle,vat) {
  if(!Array.isArray(lines)||lines.length>100||typeof vehicle!=='string'||vehicle.length>160||typeof vat!=='string'||vat.length>32)return null
  const ids=new Set(),clean=[]
  for(const line of lines){
    if(!line||!['labour','parts'].includes(line.kind))return null
    const fields={id:180,description:500,quantity:32,price:32,source:500}
    if(Object.entries(fields).some(([field,max])=>typeof line[field]!=='string'||line[field].length>max))return null
    if(!line.id||ids.has(line.id))return null
    ids.add(line.id)
    clean.push({id:line.id,kind:line.kind,description:line.description,quantity:line.quantity,price:line.price,source:line.source})
  }
  const payload={vehicle,vat_rate:vat,lines:clean}
  // Leave room for JSONB's additional spacing in the database representation.
  return new TextEncoder().encode(JSON.stringify(payload)).length<=240000?payload:null
}
const draftMeta='id,vehicle,revision,updated_at'
function draftDisplayName(draft) {
  return (draft.vehicle.trim()||'Untitled estimate')+' · '+new Date(draft.updated_at).toLocaleString('en-IE')
}

function EstimatePanel({lines,onChange,open,onOpen}) {
  const [vat,setVat]=useState('')
  const [vehicle,setVehicle]=useState('')
  const [drafts,setDrafts]=useState([])
  const [draftReady,setDraftReady]=useState(false)
  const [draftBusy,setDraftBusy]=useState(false)
  const [draftMessage,setDraftMessage]=useState('')
  const [draftRefresh,setDraftRefresh]=useState(0)
  const [selectedDraft,setSelectedDraft]=useState('')
  const [activeDraft,setActiveDraft]=useState(null)
  const [savedSnapshot,setSavedSnapshot]=useState('')
  const payload=estimateDraftPayload(lines,vehicle,vat)
  const snapshot=payload?JSON.stringify(payload):null
  const hasContent=lines.length>0||vehicle!==''||vat!==''
  const dirty=activeDraft?(snapshot===null||snapshot!==savedSnapshot):hasContent
  useEffect(()=>{
    if(!open)return
    let alive=true
    async function list(){
      try {
        const {data,error}=await supabase.from('data_centre_estimate_drafts').select(draftMeta).order('updated_at',{ascending:false}).order('id',{ascending:true}).limit(100)
        if(error)throw error
        if(alive){setDrafts(data||[]);setDraftReady(true)}
      }catch{if(alive){setDraftReady(false);setDraftMessage('Could not load saved drafts. Refresh the list to retry.')}}
    }
    list()
    return()=>{alive=false}
  },[open,draftRefresh])
  useEffect(()=>{
    if(!dirty)return
    const warn=event=>{event.preventDefault();event.returnValue=''}
    window.addEventListener('beforeunload',warn)
    return()=>window.removeEventListener('beforeunload',warn)
  },[dirty])
  function updateList(row){setDrafts(prev=>[row,...prev.filter(item=>item.id!==row.id)].slice(0,100))}
  async function saveDraft(asNew=false){
    if(draftBusy||!payload||!hasContent)return
    setDraftBusy(true);setDraftMessage('')
    const saved=JSON.stringify(payload)
    try{
      const dataTable=supabase.from('data_centre_estimate_drafts')
      const query=activeDraft&&!asNew?dataTable.update(payload).eq('id',activeDraft.id).eq('revision',activeDraft.revision):dataTable.insert(payload)
      const {data,error}=await query.select(draftMeta).maybeSingle()
      if(error)throw error
      if(!data){setDraftMessage('This draft changed or was removed elsewhere. Use Save as new to keep your current work, or reopen the latest version.');return}
      setActiveDraft(data);setSavedSnapshot(saved);setSelectedDraft(data.id);updateList(data);setDraftRefresh(n=>n+1);setDraftMessage('Draft saved.')
    }catch{setDraftMessage('Could not save this draft. Your current entries are still on this page.')}
    finally{setDraftBusy(false)}
  }
  async function loadDraft(){
    if(draftBusy||!selectedDraft)return
    setDraftBusy(true);setDraftMessage('')
    try{
      const {data,error}=await supabase.from('data_centre_estimate_drafts').select(draftMeta+',vat_rate,lines').eq('id',selectedDraft).maybeSingle()
      if(error||!data)throw error||new Error('Draft unavailable')
      const loaded=estimateDraftPayload(data.lines,data.vehicle,data.vat_rate)
      if(!loaded){setDraftMessage('This saved draft could not be read safely. Your current estimate was not changed.');return}
      // Ask after retrieval so edits made while loading are not silently replaced.
      if(!window.confirm('Open this saved draft and replace the estimate currently on the page?'))return
      onChange(loaded.lines);setVehicle(loaded.vehicle);setVat(loaded.vat_rate)
      const meta={id:data.id,revision:data.revision,vehicle:data.vehicle,updated_at:data.updated_at}
      setActiveDraft(meta);updateList(meta)
      setSavedSnapshot(JSON.stringify(loaded));setDraftMessage('Draft opened.')
    }catch{setDraftMessage('Could not open this draft. Your current estimate is unchanged.')}
    finally{setDraftBusy(false)}
  }
  function newDraft(){
    if(dirty&&!window.confirm('Start a new estimate and discard the unsaved changes currently on this page?'))return
    onChange([]);setVehicle('');setVat('');setActiveDraft(null);setSavedSnapshot('');setSelectedDraft('');setDraftMessage('')
  }
  async function deleteDraft(){
    const row=drafts.find(item=>item.id===selectedDraft)
    if(draftBusy||!row||!window.confirm('Delete this saved estimate draft? This does not delete any invoices or historical records.'))return
    setDraftBusy(true);setDraftMessage('')
    try{
      const {data,error}=await supabase.from('data_centre_estimate_drafts').delete().eq('id',row.id).eq('revision',row.revision).select('id').maybeSingle()
      if(error||!data)throw error||new Error('Draft changed')
      setDrafts(prev=>prev.filter(item=>item.id!==row.id));setSelectedDraft('');setDraftRefresh(n=>n+1)
      if(activeDraft?.id===row.id){setActiveDraft(null);setSavedSnapshot('')}
      setDraftMessage('Saved draft deleted. Any open estimate entries remain on this page.')
    }catch{setDraftMessage('Could not delete the draft. It may have changed on another device; refresh the list.')}
    finally{setDraftBusy(false)}
  }
  const totals=estimateTotals(lines,vat)
  const money=cents=>cents==null?'—':fmt(cents/100)
  function edit(id,field,value){onChange(prev=>prev.map(line=>line.id===id?{...line,[field]:value}:line))}
  function manual(kind){onChange(prev=>[...prev,{id:'manual:'+crypto.randomUUID(),kind,description:'',quantity:'1',price:'',source:'Manual entry'}])}
  return <article className="dc-card">
    <div className="dc-card-heading"><div><h2>Repair estimate {lines.length>0?'('+lines.length+' items)':''}</h2><p>Private estimate draft · No invoice or historical records changed</p></div><div className="dc-toolbar"><button type="button" aria-expanded={open} onClick={()=>onOpen(!open)}>{open?'Hide draft':'Open draft'}</button></div></div>
    {open&&<>
      <div className="dc-record">
        <div className="dc-filters"><label>Saved estimates (most recent 100)<select value={selectedDraft} disabled={draftBusy} onChange={e=>setSelectedDraft(e.target.value)}><option value="">Select a saved draft</option>{drafts.map(draft=><option key={draft.id} value={draft.id}>{draftDisplayName(draft)}</option>)}</select></label></div>
        <div className="dc-toolbar">
          <button type="button" disabled={draftBusy||!selectedDraft} onClick={loadDraft}>Open saved draft</button>
          <button type="button" disabled={draftBusy||!payload||!hasContent||!dirty} onClick={()=>saveDraft()}>{activeDraft?'Save changes':'Save draft'}</button>
          {activeDraft&&<button type="button" disabled={draftBusy||!payload||!hasContent} onClick={()=>saveDraft(true)}>Save as new</button>}
          <button type="button" disabled={draftBusy} onClick={newDraft}>New draft</button>
          <button type="button" disabled={draftBusy||!selectedDraft} onClick={deleteDraft}>Delete saved draft</button>
          <button type="button" disabled={draftBusy} onClick={()=>setDraftRefresh(n=>n+1)}>Refresh saved drafts</button>
        </div>
        <p className="dc-footnote">{draftBusy?'Working…':dirty?'Unsaved changes':activeDraft?'Saved draft':'No open saved draft'}{activeDraft?' · Open estimate: '+(activeDraft.vehicle.trim()||'Untitled estimate'):''}{draftReady?'':' · Draft list not loaded'}</p>
        {!payload&&<p role="status">This draft exceeds the storage limits (100 items, 500 characters per description/reference). Shorten it before saving.</p>}
        {draftMessage&&<p role="status">{draftMessage}</p>}
      </div>
      <div className="dc-filters"><label>Vehicle for this estimate<input maxLength={160} value={vehicle} onChange={e=>setVehicle(e.target.value)} placeholder="Make, model, registration"/></label><label>VAT rate (%)<input type="number" min="0" max="100" step="0.01" value={vat} onChange={e=>setVat(e.target.value)} placeholder="Enter applicable rate"/></label></div>
      <p className="dc-footnote">Confirm all quantities, current hourly rates, VAT and part fitment before quoting. Historical references from another vehicle are comparisons only. Use this estimate for a single VAT rate; quantities for parts start at 1, not the historical invoice quantity. Numbers allow up to four decimal places.</p>
      {lines.map(line=><div key={line.id} className="dc-record">
        <div className="dc-meta"><strong>{line.kind==='labour'?'Labour':'Part'}</strong><span>Reference: {line.source}</span></div>
        <div className="dc-filters">
          <label>Description<input maxLength={500} value={line.description} onChange={e=>edit(line.id,'description',e.target.value)}/></label>
          <label>{line.kind==='labour'?'Hours':'Quantity'}<input type="number" min="0.0001" max="10000" step="any" value={line.quantity} onChange={e=>edit(line.id,'quantity',e.target.value)}/></label>
          <label>{line.kind==='labour'?'Rate per hour excl. VAT (€)':'Unit price excl. VAT (€)'}<input type="number" min="0" max="100000" step="any" value={line.price} onChange={e=>edit(line.id,'price',e.target.value)}/></label>
        </div>
        <div className="dc-toolbar"><strong>Line excl. VAT: {money(estimateLineCents(line))}</strong><button type="button" onClick={()=>onChange(prev=>prev.filter(item=>item.id!==line.id))}>Remove</button></div>
      </div>)}
      <div className="dc-toolbar"><button type="button" onClick={()=>manual('labour')}>Add labour manually</button><button type="button" onClick={()=>manual('parts')}>Add part manually</button></div>
      {lines.length>0&&<div className="dc-values">
        <div><small>Labour excl. VAT</small><strong>{totals?money(lines.filter(l=>l.kind==='labour').reduce((s,l)=>s+estimateLineCents(l),0)):'—'}</strong></div>
        <div><small>Parts excl. VAT</small><strong>{totals?money(lines.filter(l=>l.kind==='parts').reduce((s,l)=>s+estimateLineCents(l),0)):'—'}</strong></div>
        <div><small>Subtotal excl. VAT</small><strong>{money(totals?.subtotalCents)}</strong></div>
        <div><small>VAT</small><strong>{money(totals?.vatCents)}</strong></div>
        <div><small>Estimate incl. VAT</small><strong>{money(totals?.totalCents)}</strong></div>
      </div>}
      {lines.length>0&&!totals&&<p role="status">Complete each item with a description, positive quantity and valid price to calculate the estimate.</p>}
      {totals&&totals.vatCents===null&&<p role="status">Enter the applicable VAT rate to calculate the inclusive total.</p>}
      {lines.length>0&&<EstimateExport key={JSON.stringify(lines.map(({id,kind,description,quantity,price})=>[id,kind,description,quantity,price]))} lines={lines}/>}
      <p className="dc-footnote">Select Save draft or Save changes before leaving. Drafts are private to the signed-in account; unsaved edits reset when navigating away or reloading.</p>
    </>}
  </article>
}

function Record({row,tab,onAdd,estimateIds}) {
  const labourEstimate=tab==='labour'?estimateSource(row,'labour'):null
  return <div className="dc-record">
    <div className="dc-meta"><span>{date(row.date)}{row.invoice_number?' · Invoice '+row.invoice_number:''}{row.registration?' · '+row.registration:''}</span><span>{row.kind==='sale-only'?(row.unmatched_quantity!=null?'Unmatched sale · Qty '+row.unmatched_quantity:'Sale only — purchase not linked'):row.kind==='purchase'?(row.supplier||'Supplier not recorded'):row.customer_name||'Customer not recorded'}</span></div>
    {<div className="dc-meta">{row.vehicle_match_status==='conflict'?<strong>Vehicle details conflict — verify before using as a pricing guide.</strong>:row.vehicle_match_status==='unassigned'?<span>Vehicle registration not recorded.</span>:null}{row.vehicle_year_basis==='registration_year'&&<span>Year from registration</span>}{row.vehicle_year_basis==='unknown'&&<span>Vehicle year unverified</span>}{row.source_sheet&&<span>Source: sheet {row.source_sheet.trim()}, row {row.source_row}</span>}{row.source_line_ref&&<span>Source line: {row.source_line_ref}</span>}</div>}
    {tab==='labour'?<div className="dc-values">
      <div><small>Billed hours</small><strong>{hours(row.billed_hours)}</strong></div>
      <div><small>Hourly rate</small><strong>{fmt(row.hourly_rate,row.currency)}</strong></div>
      <div><small>Charge excl. VAT</small><strong>{fmt(row.charge_ex_vat,row.currency)}</strong></div>
      <div><small>Charge incl. VAT</small><strong>{fmt(row.charge_inc_vat,row.currency)}</strong></div>
      <div><small>Actual hours</small><strong>{hours(row.actual_hours)}</strong></div>
      <div><small>Pricing</small><strong>{row.pricing_type==='unknown'?'Nonstandard / unverified':row.pricing_type}</strong></div>
      {labourEstimate&&<div className="dc-toolbar"><button type="button" disabled={estimateIds.has(labourEstimate.id)} onClick={()=>onAdd(labourEstimate)}>{estimateIds.has(labourEstimate.id)?'Added to estimate':'Add historical labour to estimate'}</button></div>}
    </div>:<div className="dc-values">
      <div><small>Cost incl. VAT / unit</small><strong>{fmt(row.unit_cost_inc_vat,row.currency)}</strong>{row.unit_cost_ex_vat!=null&&<small>{fmt(row.unit_cost_ex_vat,row.currency)} excl. VAT</small>}</div>
      <div><small>Recorded quantity</small><strong>{row.quantity==null?'—':Number(row.quantity).toLocaleString('en-IE',{maximumFractionDigits:4})}</strong><small>{row.kind==='purchase'?'Purchased':'Sold'}</small></div>
      <div><small>Recommended retail / unit{row.retail_vat_included===true?' incl. VAT':row.retail_vat_included===false?' excl. VAT':' (VAT basis unknown)'}</small><strong>{fmt(row.recommended_retail,row.currency)}</strong></div>
      <div><small>Sold for / unit excl. VAT (invoice entry)</small>{row.sales?.length?row.sales.map(s=>{const partEstimate=estimateSource(s,'parts');return <div key={s.id}><strong>{fmt(s.unit_sold_ex_vat,s.currency)}</strong><small>{fmt(s.unit_sold_inc_vat,s.currency)} incl. VAT</small><small>{date(s.sale_date)}{s.quantity!=null?' · Invoice qty '+s.quantity:''}{s.matched_quantity!=null?' · Matched qty '+s.matched_quantity:''}{s.invoice_number?' · Invoice '+s.invoice_number:''}</small>{partEstimate&&<div className="dc-toolbar"><button type="button" disabled={estimateIds.has(partEstimate.id)} onClick={()=>onAdd(partEstimate)}>{estimateIds.has(partEstimate.id)?'Added to estimate':'Add unit price to estimate'}</button></div>}</div>}):<strong>—</strong>}</div>
    </div>}
  </div>
}
export default function DataCentre() {
  const [tab,setTab]=useState('labour')
  const [lastPricingTab,setLastPricingTab]=useState('labour')
  const [filters,setFilters]=useState(empty)
  const [data,setData]=useState({labour:[],parts:[],standards:[]})
  const [status,setStatus]=useState('loading')
  const [retry,setRetry]=useState(0)
  const [estimate,setEstimate]=useState([])
  const [estimateOpen,setEstimateOpen]=useState(false)
  const estimateIds=useMemo(()=>new Set(estimate.map(line=>line.id)),[estimate])
  function addEstimate(line){setEstimate(prev=>prev.some(item=>item.id===line.id)?prev:[...prev,line]);setEstimateOpen(true)}
  useEffect(()=>{
    let active=true
    Promise.all([allRows('data_centre_labour'),allRows('data_centre_part_purchases'),allRows('data_centre_part_sales'),allRows('data_centre_part_matches','purchase_id'),allRows('data_centre_labour_standards')]).then(([labour,purchases,sales,matches,standards])=>{
      if(!active)return
      setData({labour:buildLabourRows(labour),parts:buildPartsRows(purchases,sales,matches),standards})
      setStatus('ready')
    }).catch(()=>{if(active){setData({labour:[],parts:[],standards:[]});setStatus('error')}})
    return ()=>{active=false}
  },[retry])
  const standardsIndex=useMemo(()=>indexLabourStandards(data.standards),[data.standards])
  const rows=data[tab]||emptyPricingRows
  const groups=useMemo(()=>groupRows(rows,filters,tab),[rows,filters,tab])
  const allVehicles=useMemo(()=>[...data.labour,...data.parts],[data.labour,data.parts])
  const makeOptions=optionValues(allVehicles,'make',{})
  const modelOptions=optionValues(allVehicles,'model',{make:filters.make})
  const yearOptions=optionValues(allVehicles,'vehicle_year',{make:filters.make,model:filters.model})
  function chooseTab(next) {setTab(next);if(next!=='supplier'&&next!==lastPricingTab){setLastPricingTab(next);setFilters(f=>({...f,search:'',customer:''}))}}
  function refresh(){setStatus('loading');setData({labour:[],parts:[],standards:[]});setRetry(n=>n+1)}
  return <section className="dc-workspace">
    <div className="dc-tabs" aria-label="Pricing database">
      <button type="button" aria-pressed={tab==='labour'} onClick={()=>chooseTab('labour')}>Labour Data</button>
      <button type="button" aria-pressed={tab==='parts'} onClick={()=>chooseTab('parts')}>Parts Price Data</button>
      <button type="button" aria-pressed={tab==='supplier'} onClick={()=>chooseTab('supplier')}>Supplier Review</button>
    </div>
    <SupplierReview active={tab==='supplier'}/>
    <div hidden={tab==='supplier'} style={{display:tab==='supplier'?'none':'contents'}}>
    <div className="dc-filters">
      <Filter label="Make" value={filters.make} options={makeOptions} onChange={make=>setFilters(f=>({...f,make,model:'',year:''}))}/>
      <Filter label="Model (optional)" value={filters.model} options={modelOptions} onChange={model=>setFilters(f=>({...f,model,year:''}))}/>
      <Filter label="Vehicle year (optional)" value={filters.year} options={yearOptions} onChange={year=>setFilters(f=>({...f,year}))}/>
      <label>{tab==='labour'?'Search repair':'Search part'}<input value={filters.search} onChange={e=>setFilters(f=>({...f,search:e.target.value}))} placeholder={tab==='labour'?'Full service':'Water pump'}/></label>
      <label>Registration (optional)<input value={filters.registration} onChange={e=>setFilters(f=>({...f,registration:e.target.value}))} placeholder="Vehicle reg"/></label>
      {tab==='labour'&&<label>Customer type<select value={filters.customer} onChange={e=>setFilters(f=>({...f,customer:e.target.value}))}><option value="">All</option><option value="private">Private</option><option value="commercial">Commercial</option></select></label>}
    </div>
    <div className="dc-toolbar"><button type="button" onClick={()=>setFilters(empty)}>Clear filters</button><button type="button" onClick={refresh}>Refresh data</button>{(filters.make||filters.model||filters.year||filters.registration)&&<button type="button" onClick={()=>setFilters(f=>({...f,make:'',model:'',year:'',registration:''}))}>Compare all vehicles</button>}<span>{status==='ready'?groups.length+' results':''}</span></div>
    <EstimatePanel lines={estimate} onChange={setEstimate} open={estimateOpen} onOpen={setEstimateOpen}/>
    {status==='loading'?<p role="status">Loading pricing records…</p>:status==='error'?<p role="alert">Unable to load pricing records. Refresh to try again.</p>:groups.length===0?<p className="dc-empty">{rows.length?'No matching records for these filters. Use Compare all vehicles to view other vehicle references; part fitment is not confirmed.':'No historical records imported yet.'}</p>:groups.map(({key,latest,history,unmatchedSales})=><article className="dc-card" key={key}>
      <div className="dc-card-heading"><div><h2>{latest.label}</h2><p>{[latest.make,latest.model,latest.vehicle_year].filter(Boolean).join(' ')||'Vehicle not recorded'}{tab==='labour'?' · '+(latest.customer_type||'Unclassified'):''}</p></div><span>{latest.kind==='sale-only'?'Latest sale':'Latest '+(tab==='parts'?'purchase':'invoice')}</span></div>
      {tab==='labour'&&<StandardHours row={latest} index={standardsIndex}/>}
      <Record row={latest} tab={tab} onAdd={addEstimate} estimateIds={estimateIds}/>
      {history.length>0&&<details><summary>{tab==='parts'?(latest.kind==='purchase'?'Previous purchases':'Previous sales'):'Previous records'} ({history.length})</summary>{history.map(row=><Record key={row.kind+':'+row.id} row={row} tab={tab} onAdd={addEstimate} estimateIds={estimateIds}/>)}</details>}
      {tab==='parts'&&unmatchedSales?.length>0&&<details><summary>Unmatched sales ({unmatchedSales.length})</summary>{unmatchedSales.map(row=><Record key={'unmatched:'+row.id} row={row} tab={tab} onAdd={addEstimate} estimateIds={estimateIds}/>)}</details>}
    </article>)}
    <p className="dc-footnote">{tab==='labour'?'Historical billed hours are not actual mechanic working hours. Owner-approved standards are shown separately when available. Model-wide standards are not measured times for every vehicle year.':'Selling prices appear only where a sale has been recorded. Unmatched sales remain separate from purchase history. Credit notes are excluded from the price guide. Prices are per unit; use the excluding-VAT price in an invoice that calculates VAT separately. Recorded quantity refers to the historical invoice, not the quantity required on another vehicle. Missing VAT information is not estimated.'} Missing values are shown as —.</p>
    </div>
  </section>
}
