import { useEffect, useMemo, useState } from 'react'
import { supabase } from '../lib/supabase'
import { optionValues, buildLabourRows, buildPartsRows, groupRows, indexLabourStandards, findLabourStandard } from '../lib/dataCentreModel'
import './DataCentre.css'

const empty = { make: '', model: '', year: '', search: '', customer: '', registration: '' }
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
function Record({row,tab}) {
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
    </div>:<div className="dc-values">
      <div><small>Cost incl. VAT / unit</small><strong>{fmt(row.unit_cost_inc_vat,row.currency)}</strong>{row.unit_cost_ex_vat!=null&&<small>{fmt(row.unit_cost_ex_vat,row.currency)} excl. VAT</small>}</div>
      <div><small>Recorded quantity</small><strong>{row.quantity==null?'—':Number(row.quantity).toLocaleString('en-IE',{maximumFractionDigits:4})}</strong><small>{row.kind==='purchase'?'Purchased':'Sold'}</small></div>
      <div><small>Recommended retail / unit{row.retail_vat_included===true?' incl. VAT':row.retail_vat_included===false?' excl. VAT':' (VAT basis unknown)'}</small><strong>{fmt(row.recommended_retail,row.currency)}</strong></div>
      <div><small>Sold for / unit excl. VAT (invoice entry)</small>{row.sales?.length?row.sales.map(s=><div key={s.id}><strong>{fmt(s.unit_sold_ex_vat,s.currency)}</strong><small>{fmt(s.unit_sold_inc_vat,s.currency)} incl. VAT</small><small>{date(s.sale_date)}{s.quantity!=null?' · Invoice qty '+s.quantity:''}{s.matched_quantity!=null?' · Matched qty '+s.matched_quantity:''}{s.invoice_number?' · Invoice '+s.invoice_number:''}</small></div>):<strong>—</strong>}</div>
    </div>}
  </div>
}
export default function DataCentre() {
  const [tab,setTab]=useState('labour')
  const [filters,setFilters]=useState(empty)
  const [data,setData]=useState({labour:[],parts:[],standards:[]})
  const [status,setStatus]=useState('loading')
  const [retry,setRetry]=useState(0)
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
  const rows=data[tab]
  const groups=useMemo(()=>groupRows(rows,filters,tab),[rows,filters,tab])
  const allVehicles=useMemo(()=>[...data.labour,...data.parts],[data.labour,data.parts])
  const makeOptions=optionValues(allVehicles,'make',{})
  const modelOptions=optionValues(allVehicles,'model',{make:filters.make})
  const yearOptions=optionValues(allVehicles,'vehicle_year',{make:filters.make,model:filters.model})
  function chooseTab(next) {setTab(next);setFilters(f=>({...f,search:'',customer:''}))}
  function refresh(){setStatus('loading');setData({labour:[],parts:[],standards:[]});setRetry(n=>n+1)}
  return <section className="dc-workspace">
    <div className="dc-tabs" aria-label="Pricing database">
      <button type="button" aria-pressed={tab==='labour'} onClick={()=>chooseTab('labour')}>Labour Data</button>
      <button type="button" aria-pressed={tab==='parts'} onClick={()=>chooseTab('parts')}>Parts Price Data</button>
    </div>
    <div className="dc-filters">
      <Filter label="Make" value={filters.make} options={makeOptions} onChange={make=>setFilters(f=>({...f,make,model:'',year:''}))}/>
      <Filter label="Model (optional)" value={filters.model} options={modelOptions} onChange={model=>setFilters(f=>({...f,model,year:''}))}/>
      <Filter label="Vehicle year (optional)" value={filters.year} options={yearOptions} onChange={year=>setFilters(f=>({...f,year}))}/>
      <label>{tab==='labour'?'Search repair':'Search part'}<input value={filters.search} onChange={e=>setFilters(f=>({...f,search:e.target.value}))} placeholder={tab==='labour'?'Full service':'Water pump'}/></label>
      <label>Registration (optional)<input value={filters.registration} onChange={e=>setFilters(f=>({...f,registration:e.target.value}))} placeholder="Vehicle reg"/></label>
      {tab==='labour'&&<label>Customer type<select value={filters.customer} onChange={e=>setFilters(f=>({...f,customer:e.target.value}))}><option value="">All</option><option value="private">Private</option><option value="commercial">Commercial</option></select></label>}
    </div>
    <div className="dc-toolbar"><button type="button" onClick={()=>setFilters(empty)}>Clear filters</button><button type="button" onClick={refresh}>Refresh data</button>{(filters.make||filters.model||filters.year||filters.registration)&&<button type="button" onClick={()=>setFilters(f=>({...f,make:'',model:'',year:'',registration:''}))}>Compare all vehicles</button>}<span>{status==='ready'?groups.length+' results':''}</span></div>
    {status==='loading'?<p role="status">Loading pricing records…</p>:status==='error'?<p role="alert">Unable to load pricing records. Refresh to try again.</p>:groups.length===0?<p className="dc-empty">{rows.length?'No matching records for these filters. Use Compare all vehicles to view other vehicle references; part fitment is not confirmed.':'No historical records imported yet.'}</p>:groups.map(({key,latest,history,unmatchedSales})=><article className="dc-card" key={key}>
      <div className="dc-card-heading"><div><h2>{latest.label}</h2><p>{[latest.make,latest.model,latest.vehicle_year].filter(Boolean).join(' ')||'Vehicle not recorded'}{tab==='labour'?' · '+(latest.customer_type||'Unclassified'):''}</p></div><span>{latest.kind==='sale-only'?'Latest sale':'Latest '+(tab==='parts'?'purchase':'invoice')}</span></div>
      {tab==='labour'&&<StandardHours row={latest} index={standardsIndex}/>}
      <Record row={latest} tab={tab}/>
      {history.length>0&&<details><summary>{tab==='parts'?(latest.kind==='purchase'?'Previous purchases':'Previous sales'):'Previous records'} ({history.length})</summary>{history.map(row=><Record key={row.kind+':'+row.id} row={row} tab={tab}/>)}</details>}
      {tab==='parts'&&unmatchedSales?.length>0&&<details><summary>Unmatched sales ({unmatchedSales.length})</summary>{unmatchedSales.map(row=><Record key={'unmatched:'+row.id} row={row} tab={tab}/>)}</details>}
    </article>)}
    <p className="dc-footnote">{tab==='labour'?'Historical billed hours are not actual mechanic working hours. Owner-approved standards are shown separately when available. Model-wide standards are not measured times for every vehicle year.':'Selling prices appear only where a sale has been recorded. Unmatched sales remain separate from purchase history. Credit notes are excluded from the price guide. Prices are per unit; use the excluding-VAT price in an invoice that calculates VAT separately. Recorded quantity refers to the historical invoice, not the quantity required on another vehicle. Missing VAT information is not estimated.'} Missing values are shown as —.</p>
  </section>
}
