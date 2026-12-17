function norm(v) { return String(v ?? '').trim().toLowerCase().replace(/\s+/g,' ') }

function registrationKey(v) { return String(v ?? '').toUpperCase().replace(/[^A-Z0-9]/g,'') }

export function normalisePartName(v) {
  const name=String(v??'').trim().replace(/\s+/g,' ');
  const key=name.toLowerCase().replace(/[-–]/g,' ').replace(/\s+/g,' ').trim();
  const aliases={'oil filter':'Oil filter','air filter':'Air filter','fuel filter':'Fuel filter','water pump':'Water pump','waterpump':'Water pump','front brake pads':'Front brake pads','front brake pad set':'Front brake pads','rear brake pads':'Rear brake pads','rear brake pad set':'Rear brake pads','front brake discs':'Front brake discs','rear brake discs':'Rear brake discs','clutch kit':'Clutch kit','pollen filter':'Pollen filter','cabin filter':'Pollen filter','brake pads front':'Front brake pads','brake pads rear':'Rear brake pads'};
  return aliases[key]||name;
}

function newest(a,b) { return String(b.date??'').localeCompare(String(a.date??''))||String(b.created_at??'').localeCompare(String(a.created_at??''))||String(b.id).localeCompare(String(a.id)) }

export function matchesVehicle(row,f) { return (!f.make||norm(row.make)===norm(f.make))&&(!f.model||norm(row.model)===norm(f.model))&&(!f.year||String(row.vehicle_year??'')===String(f.year)) }

export function optionValues(rows,key,f) { return [...new Map(rows.filter(r=>matchesVehicle(r,f)&&norm(r[key])).map(r=>[norm(r[key]),String(r[key]).trim()])).values()].sort((a,b)=>a.localeCompare(b,undefined,{numeric:true})) }

export function buildLabourRows(rows) { return rows.map(r=>({...r,label:r.repair_description,date:r.invoice_date,kind:'labour'})) }

function isInvoice(r) { return (!r.document_kind||r.document_kind==='invoice') }

function positiveQuantity(v) { return v!=null&&v!==''&&Number.isFinite(Number(v))&&Number(v)>0?Number(v):null }

export function buildPartsRows(purchases,sales,matches) {
  const pp=purchases.filter(isInvoice),ss=sales.filter(isInvoice);
  const bySale=new Map(ss.map(s=>[s.id,s])),byP=new Map(pp.map(p=>[p.id,p]));
  const pairs=new Set(), links=[];
  for(const m of matches) {
    const p=byP.get(m.purchase_id),s=bySale.get(m.sale_id);
    if(!p||!s||!['manual','verified_import'].includes(m.match_method))continue;
    const pk=registrationKey(p.registration),sk=registrationKey(s.registration);
    if(pk&&sk&&pk!==sk)continue;
    if(p.vehicle_match_status==='conflict'||s.vehicle_match_status==='conflict')continue;
    const key=JSON.stringify([p.id,s.id]);if(pairs.has(key))continue;pairs.add(key);
    const q=positiveQuantity(m.matched_quantity);
    if(m.matched_quantity!=null&&q===null)continue;
    if(q===null&&(positiveQuantity(p.quantity)!==null||positiveQuantity(s.quantity)!==null))continue;
    links.push({p,s,q});
  }
  const pTotals=new Map(),sTotals=new Map(),pCounts=new Map(),sCounts=new Map(),pUnknown=new Set(),sUnknown=new Set();
  for(const {p,s,q} of links){pTotals.set(p.id,(pTotals.get(p.id)||0)+(q||0));sTotals.set(s.id,(sTotals.get(s.id)||0)+(q||0));pCounts.set(p.id,(pCounts.get(p.id)||0)+1);sCounts.set(s.id,(sCounts.get(s.id)||0)+1);if(q===null){pUnknown.add(p.id);sUnknown.add(s.id)}}
  const badP=new Set(pp.filter(p=>(positiveQuantity(p.quantity)!==null&&(pTotals.get(p.id)||0)>Number(p.quantity)+0.00001)||(pUnknown.has(p.id)&&(pCounts.get(p.id)||0)>1)).map(p=>p.id));
  const badS=new Set(ss.filter(s=>(positiveQuantity(s.quantity)!==null&&(sTotals.get(s.id)||0)>Number(s.quantity)+0.00001)||(sUnknown.has(s.id)&&(sCounts.get(s.id)||0)>1)).map(s=>s.id));
  const byPurchase=new Map(),allocated=new Map(),linked=new Set();
  for(const {p,s,q} of links){if(badP.has(p.id)||badS.has(s.id))continue;const list=byPurchase.get(p.id)||[];list.push({...s,matched_quantity:q});byPurchase.set(p.id,list);linked.add(s.id);allocated.set(s.id,(allocated.get(s.id)||0)+(q||0))}
  const result=pp.map(p=>({...p,label:normalisePartName(p.part_name),date:p.purchase_date,kind:'purchase',sales:(byPurchase.get(p.id)||[]).sort((a,b)=>newest({...a,date:a.sale_date},{...b,date:b.sale_date}))}));
  for(const s of ss){const total=positiveQuantity(s.quantity),remaining=total===null?null:Math.max(0,total-(allocated.get(s.id)||0));if(!linked.has(s.id)||(remaining!==null&&remaining>0.00001))result.push({...s,label:normalisePartName(s.part_name),date:s.sale_date,kind:'sale-only',unmatched_quantity:remaining,sales:[s]})}
  return result;
}

export function groupRows(rows,filters,kind) {
  const groups=new Map();
  for(const r of rows){
    if(!matchesVehicle(r,filters)||(!norm(r.label).includes(norm(filters.search))&&!norm(r.original_description).includes(norm(filters.search)))||(kind==='labour'&&filters.customer&&r.customer_type!==filters.customer)||(filters.registration&&!registrationKey(r.registration).includes(registrationKey(filters.registration))))continue;
    const complete=norm(r.make)&&norm(r.model)&&r.vehicle_year&&!['conflict','unassigned'].includes(r.vehicle_match_status);
    const key=JSON.stringify([norm(r.make),norm(r.model),r.vehicle_year??null,norm(r.label),kind==='labour'?r.customer_type??null:null,complete?null:(r.vehicle_match_status==='conflict'?'conflict:':'')+(registrationKey(r.registration)||r.id)]);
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
