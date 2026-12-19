// Pure, review-only repair estimate calculations and invoice entry exports.
// No default VAT, rates, vehicle fitment, RRP conversion or financial writes.
import {isIdentifiedVehicle} from './dataCentreModel.js'
export const MAX_ESTIMATE_LINES=100
const MAX_Q=10000,MAX_PRICE=100000
const norm=v=>typeof v==='string'?v.trim().toLowerCase().replace(/\s+/g,' '):''
function scaled(value,places,max,allowZero=false){
  if(typeof value!=='string'&&typeof value!=='number')return null
  const s=String(value).trim()
  if(!new RegExp('^(?:\\d+(?:\\.\\d{0,'+places+'})?|\\.\\d{1,'+places+'})$').test(s)||s.length>32)return null
  const [whole,frac='']=s.split('.'),factor=10n**BigInt(places)
  const n=BigInt(whole||'0')*factor+BigInt((frac+'0'.repeat(places)).slice(0,places)||'0')
  return n>BigInt(max)*factor||(!allowZero&&n===0n)?null:n
}
const roundDiv=(n,d)=>(n+d/2n)/d
const cents=v=>scaled(v,2,1000000000,true)
const units=v=>scaled(v,4,MAX_Q)
const price=v=>scaled(v,4,MAX_PRICE,true)
function decimalString(n,places=4,minPlaces=0){
  const sign=n<0n?'-':'',abs=n<0n?-n:n,factor=10n**BigInt(places)
  let frac=(abs%factor).toString().padStart(places,'0').replace(/0+$/,'')
  frac=frac.padEnd(minPlaces,'0')
  return sign+(abs/factor).toString()+(frac?'.'+frac:'')
}
export function estimateLineCents(line){
  if(!line||!['labour','parts'].includes(line.kind)||typeof line.description!=='string'||!line.description.trim()||line.description.length>500)return null
  const q=units(line.quantity),p=price(line.price)
  if(q===null||p===null)return null
  return Number(roundDiv(q*p,1000000n))
}
export function estimateTotals(lines,vatRate){
  if(!Array.isArray(lines)||!lines.length||lines.length>MAX_ESTIMATE_LINES)return null
  const amounts=lines.map(estimateLineCents)
  if(amounts.some(v=>v===null))return null
  let labourCents=0,partsCents=0
  for(let i=0;i<lines.length;i++)if(lines[i].kind==='labour')labourCents+=amounts[i];else partsCents+=amounts[i]
  const subtotalCents=labourCents+partsCents
  const vat=scaled(vatRate,4,100,true)
  const vatCents=vat===null?null:Number(roundDiv(BigInt(subtotalCents)*vat,1000000n))
  return {labourCents,partsCents,subtotalCents,vatCents,totalCents:vatCents===null?null:subtotalCents+vatCents}
}
function validHistoricalSale(row){
  // Sold ex-VAT is the only quote price source. Never convert RRP or cost.
  const sold=price(row.unit_sold_ex_vat)
  if(sold===null||sold===0n)return false
  if(row.invoice_vat_rate!=null&&row.unit_sold_inc_vat!=null){
    const vat=scaled(row.invoice_vat_rate,4,100,true),gross=cents(row.unit_sold_inc_vat)
    if(vat===null||gross===null||roundDiv(sold*(1000000n+vat),100000000n)!==gross)return false
  }
  return true
}
function rowReference(row,kind){
  return [kind==='labour'?'Historical billed labour':'Historical sold unit price',row.make,row.model,row.vehicle_year,row.invoice_number?'Invoice '+row.invoice_number:null,row.invoice_date||row.sale_date].filter(Boolean).join(' · ')
}
export function estimateSource(row,kind){
  if(!row||!['labour','parts'].includes(kind)||row.currency!=='EUR'||!isIdentifiedVehicle(row)||!row.id||row.guide_excluded)return null
  if(row.document_kind!=null&&row.document_kind!=='invoice')return null
  let q,p,description
  if(kind==='labour'){
    if(row.pricing_type!=='hourly')return null
    q=units(row.billed_hours);p=price(row.hourly_rate);description=row.label||row.repair_description
    const charge=cents(row.charge_ex_vat)
    if(q===null||p===null||p===0n||charge===null||roundDiv(q*p,1000000n)!==charge)return null
  }else{
    if(!validHistoricalSale(row))return null
    q=10000n;p=price(row.unit_sold_ex_vat);description=row.part_name
  }
  if(typeof description!=='string'||!description.trim()||description.length>500)return null
  return {id:kind+':'+row.id,kind,description,quantity:decimalString(q),price:decimalString(p,4,2),source:rowReference(row,kind)}
}
// Explicitly approved future standards are separate from accepted historical rows.
export function estimateApprovedStandard(row,standard){
  if(!row||!standard||row.guide_excluded||!isIdentifiedVehicle(row)||standard.decision!=='approved'||!standard.id||
     norm(row.make)!==norm(standard.make)||norm(row.model)!==norm(standard.model)||norm(row.repair_description)!==norm(standard.repair_description)||
     (standard.vehicle_year!=null&&String(standard.vehicle_year)!==String(row.vehicle_year)))return null
  const q=units(standard.standard_hours),description=standard.repair_description
  if(q===null||typeof description!=='string'||!description.trim()||description.length>500)return null
  // Rate intentionally blank: the owner-approved hours do not establish today's rate.
  return {id:'standard:'+standard.id,kind:'labour',description,quantity:decimalString(q),price:'',
    source:['Owner-approved standard',standard.make,standard.model,standard.vehicle_year||'Model-wide',standard.approved_on].filter(Boolean).join(' · ')}
}
export function spreadsheetDescription(value){
  const clean=String(value??'').replace(/[\u0000-\u001f\u007f-\u009f]/g,' ').replace(/\s+/g,' ').trim()
  return /^[=+\-@]/.test(clean.normalize('NFKC').trimStart())?"'"+clean:clean
}
function delimitedCell(value,delimiter){
  const text=String(value)
  return text.includes(delimiter)||text.includes('"')?'"'+text.replace(/"/g,'""')+'"':text
}
export function invoiceEntryRows(lines,kind='all'){
  if(!['all','labour','parts'].includes(kind)||!estimateTotals(lines,'')||lines.some(l=>!spreadsheetDescription(l.description)))return null
  const chosen=lines.filter(line=>kind==='all'||line.kind===kind)
  if(!chosen.length)return null
  return chosen.map(line=>({type:line.kind==='labour'?'Labour':'Part',
    description:spreadsheetDescription(line.description),quantity:decimalString(units(line.quantity)),
    unitPrice:decimalString(price(line.price),4,2),linePrice:decimalString(BigInt(estimateLineCents(line)),2,2)}))
}
export function invoiceEntriesText(lines,kind){
  const rows=invoiceEntryRows(lines,kind)
  return rows?rows.map(row=>[row.description,row.quantity,row.unitPrice].map(v=>delimitedCell(v,'\t')).join('\t')).join('\n'):null
}
export function invoiceEntriesCsv(lines){
  const rows=invoiceEntryRows(lines)
  if(!rows)return null
  return '\uFEFF'+[['Type','Description','Hours or quantity','Unit price excl. VAT (EUR)','Line excl. VAT (EUR)'],...rows.map(row=>[row.type,row.description,row.quantity,row.unitPrice,row.linePrice])].map(row=>row.map(v=>delimitedCell(v,',')).join(',')).join('\r\n')+'\r\n'
}
// Incomplete values remain drafts; storage validation is not quotation validation.
export function estimateDraftPayload(lines,vehicle,vat){
  if(!Array.isArray(lines)||lines.length>MAX_ESTIMATE_LINES||typeof vehicle!=='string'||vehicle.length>160||typeof vat!=='string'||vat.length>32)return null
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
  return new TextEncoder().encode(JSON.stringify(payload)).length<=240000?payload:null
}
