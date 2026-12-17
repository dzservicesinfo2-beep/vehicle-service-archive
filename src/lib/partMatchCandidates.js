// Review-only matches. Never automatically creates a verified purchase/sale link.
import { normalisePartName } from './dataCentreModel.js'
const reg = v => String(v ?? '').toUpperCase().replace(/[^A-Z0-9]/g,'')
const norm = v => String(v ?? '').trim().toLowerCase().replace(/\s+/g,' ')
const part = v => norm(normalisePartName(v))
const day = v => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(v ?? ''))) return null
  const d = new Date(v+'T00:00:00Z')
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0,10)===v ? d.getTime()/86400000 : null
}
const positive = v => v!=null && v!=='' && Number.isFinite(Number(v)) && Number(v)>0
function usable(row, dateField) {
  const r=reg(row.registration)
  return (!row.document_kind || row.document_kind==='invoice') && r.length>=5 && /[A-Z]/.test(r) && /[0-9]/.test(r) && part(row.part_name) && positive(row.quantity) && day(row[dateField])!==null && row.vehicle_match_status!=='conflict' && !/^(?:surcharge|deposit|delivery|carriage|garage waste|sundries|service parts|engine parts|parts)$/i.test(String(row.part_name??'').trim())
}
const key = row => JSON.stringify([reg(row.registration),part(row.part_name)])
export function proposePartMatches(purchases,sales,existingMatches=[],maxDays=30) {
  if(!Number.isInteger(maxDays)||maxDays<0||maxDays>365)throw Error('Invalid candidate date window')
  const usedP=new Set(existingMatches.map(m=>m.purchase_id)),usedS=new Set(existingMatches.map(m=>m.sale_id))
  const index=new Map(), candidates=new Map(), counts=new Map()
  for(const s of sales){
    if(!usable(s,'sale_date')||usedS.has(s.id))continue
    const list=index.get(key(s))||[];list.push(s);index.set(key(s),list)
  }
  for(const p of purchases){
    if(!usable(p,'purchase_date')||usedP.has(p.id))continue
    const list=(index.get(key(p))||[]).filter(s=>{
      const elapsed=day(s.sale_date)-day(p.purchase_date)
      return elapsed>=0&&elapsed<=maxDays&&['make','model','vehicle_year'].every(f=>!norm(p[f])||!norm(s[f])||norm(p[f])===norm(s[f]))
    }).map(s=>({sale_id:s.id,days_after_purchase:day(s.sale_date)-day(p.purchase_date),quantity_agrees:Math.abs(Number(p.quantity)-Number(s.quantity))<0.00001}))
    for(const c of list)counts.set(c.sale_id,(counts.get(c.sale_id)||0)+1)
    candidates.set(p.id,list)
  }
  return purchases.map(p=>{
    const options=candidates.get(p.id)||[]
    let status='no_candidate'
    if(usedP.has(p.id))status='already_linked'
    else if(!usable(p,'purchase_date'))status='insufficient_evidence'
    else if(options.length>1||options.some(c=>counts.get(c.sale_id)>1))status='ambiguous'
    else if(options.length===1)status=options[0].quantity_agrees?'review_candidate':'quantity_review'
    return {purchase_id:p.id,status,candidates:options.sort((a,b)=>a.days_after_purchase-b.days_after_purchase||String(a.sale_id).localeCompare(String(b.sale_id)))}
  })
}
