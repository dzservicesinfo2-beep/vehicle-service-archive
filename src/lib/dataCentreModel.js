function norm(v) { return String(v ?? '').trim().toLowerCase().replace(/\s+/g,' ') }

// Search aliases expand lookups, not grouping or part fitment claims.
function searchText(value) {
  return norm(value).replace(/[–—-]/g,' ').replace(/[^a-z0-9 ]/g,' ').replace(/\s+/g,' ').trim()
}
const searchAliases=[
  ['abs sensor','wheel speed sensor','abs wheel speed sensor'],
  ['cv joint','c v joint','constant velocity joint'],
  ['wheel bearing','wheel hub bearing','hub bearing'],
  ['tracking','wheel alignment'],
  ['pollen filter','cabin filter','air cabin filter'],
  ['a c compressor','ac compressor','air conditioning compressor']
];
export function matchesPricingSearch(row,query) {
  const q=searchText(query);
  if(!q)return true;
  const fields=[row.label,row.original_description,row.supplier_part_number].map(searchText);
  // Only expand a complete known synonym, so position, size and model qualifiers are not dropped.
  const variants=searchAliases.find(a=>a.includes(q))||[q];
  return variants.some(v=>fields.some(f=>(' '+f+' ').includes(' '+v+' ')||f.includes(v)));
}

function registrationKey(v) { return String(v ?? '').toUpperCase().replace(/[^A-Z0-9]/g,'') }
// Exact linkage is stricter than the forgiving registration search box.
export function exactRegistrationKey(value){
  if(typeof value!=='string'||value.length>80||! /^[A-Za-z0-9][A-Za-z0-9 -]*[A-Za-z0-9]$/.test(value.replace(/^ +| +$/g,'')))return null;
  const key=value.toUpperCase().replace(/[ -]/g,'');
  return /^[A-Z0-9]{5,15}$/.test(key)&&/[A-Z]/.test(key)&&/[0-9]/.test(key)?key:null;
}
const knownLabel=v=>!!norm(v)&&!['unknown','n/a','not recorded','-','unassigned'].includes(norm(v));
export function isIdentifiedVehicle(row){
  return !!row&&['matched','invoice_only'].includes(row.vehicle_match_status)&&knownLabel(row.make)&&knownLabel(row.model)&&!!exactRegistrationKey(row.registration);
}
const validYear=v=>Number.isInteger(Number(v))&&v!=null&&v!==''&&Number(v)>=1886&&Number(v)<=2200;
const validDate=v=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v)&&Number.isFinite(Date.parse(v+'T00:00:00Z'))&&new Date(v+'T00:00:00Z').toISOString().slice(0,10)===v;
export function approvedLabourChecklist(reviews){
  if(!Array.isArray(reviews))return null;
  const latest=reviews.filter(r=>r&&validDate(r.approved_on)).sort((a,b)=>b.approved_on.localeCompare(a.approved_on)||String(b.id??'').localeCompare(String(a.id??'')))[0];
  return latest?.decision==='approved_as_presented'&&Number.isInteger(latest.task_count)&&latest.task_count>0?latest:null;
}

export function normalisePartName(v) {
  const name=String(v??'').trim().replace(/\s+/g,' ');
  const key=name.toLowerCase().replace(/[-–]/g,' ').replace(/\s+/g,' ').trim();
  const aliases={'oil filter':'Oil filter','air filter':'Air filter','fuel filter':'Fuel filter','water pump':'Water pump','waterpump':'Water pump','front brake pads':'Front brake pads','front brake pad set':'Front brake pads','rear brake pads':'Rear brake pads','rear brake pad set':'Rear brake pads','front brake discs':'Front brake discs','rear brake discs':'Rear brake discs','clutch kit':'Clutch kit','pollen filter':'Pollen filter','cabin filter':'Pollen filter','brake pads front':'Front brake pads','brake pads rear':'Rear brake pads'};
  return aliases[key]||name;
}

function newest(a,b) { return String(b.date??'').localeCompare(String(a.date??''))||String(b.created_at??'').localeCompare(String(a.created_at??''))||String(b.id).localeCompare(String(a.id)) }

export function matchesVehicle(row,f) { return (!f.make||norm(row.make)===norm(f.make))&&(!f.model||norm(row.model)===norm(f.model))&&(!f.year||String(row.vehicle_year??'')===String(f.year)) }

export function optionValues(rows,key,f) { return [...new Map(rows.filter(r=>matchesVehicle(r,f)&&norm(r[key])).map(r=>[norm(r[key]),String(r[key]).trim()])).values()].sort((a,b)=>a.localeCompare(b,undefined,{numeric:true})) }

export function buildLabourRows(rows) { return rows.filter(r=>!r.guide_excluded).map(r=>({...r,label:r.repair_description,date:r.invoice_date,kind:'labour'})) }

// Standards are independent of historical charges and customer class.
// Never apply a model standard to an unidentified or disputed vehicle.
function standardKey(row,year) {
  return JSON.stringify([norm(row.make),norm(row.model),norm(row.repair_description),year==null?null:String(year)]);
}
export function indexLabourStandards(standards) {
  const index=new Map();
  const ordered=[...standards].sort((a,b)=>String(b.approved_on??'').localeCompare(String(a.approved_on??''))||String(b.created_at??'').localeCompare(String(a.created_at??''))||String(b.id??'').localeCompare(String(a.id??'')));
  for(const s of ordered){
    if(!norm(s.make)||!norm(s.model)||!norm(s.repair_description))continue;
    const key=standardKey(s,s.vehicle_year);
    if(!index.has(key))index.set(key,s);
  }
  return index;
}
export function findLabourStandard(row,index) {
  if(row.guide_excluded||!isIdentifiedVehicle(row)||!norm(row.repair_description))return null;
  const exact=row.vehicle_year==null?null:index.get(standardKey(row,row.vehicle_year));
  // A withdrawn year-specific standard suppresses fallback until reviewed.
  const selected=exact||index.get(standardKey(row,null));
  if(!selected||selected.decision!=='approved'||!Number.isFinite(Number(selected.standard_hours))||Number(selected.standard_hours)<=0)return null;
  return selected;
}

function isInvoice(r) { return (!r.document_kind||r.document_kind==='invoice') }

// Four-decimal fixed-point quantities keep allocation exact.
function quantityUnits(v){
  if(typeof v!=='number'&&typeof v!=='string')return null;
  const text=String(v).trim();
  if(!/^\d+(?:\.\d{1,4})?$/.test(text)||text.length>24)return null;
  const [whole,fraction='']=text.split('.');
  const scaled=BigInt(whole)*10000n+BigInt(fraction.padEnd(4,'0'));
  return scaled>0n&&scaled<=999999999999n?scaled:null;
}
const numberQuantity=q=>Number(q)/10000;
function validLink(p,s,m){
  return !!p&&!!s&&['manual','verified_import'].includes(m.match_method)&&typeof m.match_evidence==='string'&&!!m.match_evidence.trim()&&
    isIdentifiedVehicle(p)&&isIdentifiedVehicle(s)&&exactRegistrationKey(p.registration)===exactRegistrationKey(s.registration)&&
    norm(p.make)===norm(s.make)&&norm(p.model)===norm(s.model)&&
    (!validYear(p.vehicle_year)||!validYear(s.vehicle_year)||Number(p.vehicle_year)===Number(s.vehicle_year))&&
    /^[A-Z]{3}$/.test(p.currency||'')&&p.currency===s.currency&&validDate(p.purchase_date)&&validDate(s.sale_date)&&p.purchase_date<=s.sale_date&&
    norm(p.part_name)&&norm(p.part_name)===norm(s.part_name);
}
export function buildPartsRows(purchases,sales,matches){
  const pp=purchases.filter(isInvoice),ss=sales.filter(isInvoice);
  const bySale=new Map(ss.map(s=>[s.id,s])),byP=new Map(pp.map(p=>[p.id,p]));
  const pairCounts=new Map(),links=[];
  for(const m of matches){
    const key=JSON.stringify([m.purchase_id,m.sale_id]);
    pairCounts.set(key,(pairCounts.get(key)||0)+1);
  }
  for(const m of matches){
    const p=byP.get(m.purchase_id),s=bySale.get(m.sale_id),key=JSON.stringify([m.purchase_id,m.sale_id]);
    if(pairCounts.get(key)!==1||!validLink(p,s,m))continue;
    const q=quantityUnits(m.matched_quantity),pq=quantityUnits(p.quantity),sq=quantityUnits(s.quantity);
    if(q===null||pq===null||sq===null||q>pq||q>sq)continue;
    links.push({p,s,q});
  }
  const pTotals=new Map(),sTotals=new Map();
  for(const {p,s,q} of links){pTotals.set(p.id,(pTotals.get(p.id)||0n)+q);sTotals.set(s.id,(sTotals.get(s.id)||0n)+q)}
  const badP=new Set(pp.filter(p=>quantityUnits(p.quantity)!==null&&(pTotals.get(p.id)||0n)>quantityUnits(p.quantity)).map(p=>p.id));
  const badS=new Set(ss.filter(s=>quantityUnits(s.quantity)!==null&&(sTotals.get(s.id)||0n)>quantityUnits(s.quantity)).map(s=>s.id));
  const byPurchase=new Map(),allocated=new Map();
  for(const {p,s,q} of links){
    if(badP.has(p.id)||badS.has(s.id))continue;
    const list=byPurchase.get(p.id)||[];list.push({...s,matched_quantity:numberQuantity(q)});byPurchase.set(p.id,list);
    allocated.set(s.id,(allocated.get(s.id)||0n)+q);
  }
  const result=pp.map(p=>({...p,label:normalisePartName(p.part_name),date:p.purchase_date,kind:'purchase',sales:(byPurchase.get(p.id)||[]).sort((a,b)=>newest({...a,date:a.sale_date},{...b,date:b.sale_date}))}));
  for(const s of ss){
    const total=quantityUnits(s.quantity),used=allocated.get(s.id)||0n,remaining=total===null?null:total-used;
    if(used===0n||(remaining!==null&&remaining>0n))result.push({...s,label:normalisePartName(s.part_name),date:s.sale_date,kind:'sale-only',unmatched_quantity:remaining===null?null:numberQuantity(remaining),sales:[s]});
  }
  return result;
}

export function groupRows(rows,filters,kind) {
  const groups=new Map();
  for(const r of rows){
    if(!matchesVehicle(r,filters)||!matchesPricingSearch(r,filters.search)||(kind==='labour'&&filters.customer&&r.customer_type!==filters.customer)||(filters.registration&&!registrationKey(r.registration).includes(registrationKey(filters.registration))))continue;
    const complete=isIdentifiedVehicle(r)&&validYear(r.vehicle_year);
    // Supplier-specific codes remain separate evidence, not proof of interchangeability.
    const partIdentity=kind==='parts'&&norm(r.supplier_part_number)?[norm(r.supplier),norm(r.supplier_part_number)]:null;
    const key=JSON.stringify([norm(r.make),norm(r.model),r.vehicle_year??null,norm(r.label),kind==='labour'?r.customer_type??null:null,r.currency??null,partIdentity,complete?null:(r.vehicle_match_status==='conflict'?'conflict:':'')+(exactRegistrationKey(r.registration)||r.id)]);
    const items=groups.get(key)||[];items.push(r);groups.set(key,items)
  }
  return [...groups.entries()].map(([key,items])=>{
    items.sort(newest);
    if(kind==='parts'){
      const purchases=items.filter(r=>r.kind==='purchase'),sales=items.filter(r=>r.kind==='sale-only');
      if(purchases.length)return {key,latest:purchases[0],history:purchases.slice(1),unmatchedSales:sales};
    }
    return {key,latest:items[0],history:items.slice(1),unmatchedSales:[]}
  }).sort((a,b)=>[a.latest.label,a.latest.make,a.latest.model,a.latest.vehicle_year].join(' ').localeCompare([b.latest.label,b.latest.make,b.latest.model,b.latest.vehicle_year].join(' '),undefined,{numeric:true}))
}

