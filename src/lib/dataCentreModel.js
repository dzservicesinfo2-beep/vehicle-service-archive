function norm(v){return String(v??'').trim().toLowerCase()}

function newest(a,b){return String(b.date??'').localeCompare(String(a.date??''))||String(b.id).localeCompare(String(a.id))}

export function matchesVehicle(row,f){return (!f.make||norm(row.make)===norm(f.make))&&(!f.model||norm(row.model)===norm(f.model))&&(!f.year||String(row.vehicle_year??'')===f.year)}

export function optionValues(rows,key,f){return [...new Map(rows.filter(r=>matchesVehicle(r,f)&&norm(r[key])).map(r=>[norm(r[key]),String(r[key]).trim()])).values()].sort((a,b)=>a.localeCompare(b,undefined,{numeric:true}))}

export function buildLabourRows(rows){return rows.map(r=>({...r,label:r.repair_description,date:r.invoice_date,kind:'labour'}))}

export function buildPartsRows(purchases,sales,matches){const bySale=new Map(sales.map(s=>[s.id,s]));const linked=new Set();const byPurchase=new Map();for(const m of matches){const s=bySale.get(m.sale_id);if(!s)continue;linked.add(s.id);const list=byPurchase.get(m.purchase_id)||[];list.push({...s,matched_quantity:m.matched_quantity});byPurchase.set(m.purchase_id,list)}return [...purchases.map(p=>({...p,label:p.part_name,date:p.purchase_date,kind:'purchase',sales:(byPurchase.get(p.id)||[]).sort((a,b)=>newest({...a,date:a.sale_date},{...b,date:b.sale_date}))})),...sales.filter(s=>!linked.has(s.id)).map(s=>({...s,label:s.part_name,date:s.sale_date,kind:'sale-only',sales:[s]}))]}

export function groupRows(rows,filters,kind){const groups=new Map();for(const r of rows){if(!matchesVehicle(r,filters)||!norm(r.label).includes(norm(filters.search))||(kind==='labour'&&filters.customer&&r.customer_type!==filters.customer))continue;const complete=norm(r.make)&&norm(r.model)&&r.vehicle_year;const key=JSON.stringify([norm(r.make),norm(r.model),r.vehicle_year??null,norm(r.label),kind==='labour'?r.customer_type??null:null,complete?null:norm(r.registration)||r.id]);const items=groups.get(key)||[];items.push(r);groups.set(key,items)}return [...groups.entries()].map(([key,items])=>{items.sort((a,b)=>kind==='parts'&&a.kind!==b.kind?(a.kind==='purchase'?-1:1):newest(a,b));return {key,latest:items[0],history:items.slice(1)}}).sort((a,b)=>[a.latest.label,a.latest.make,a.latest.model,a.latest.vehicle_year].join(' ').localeCompare([b.latest.label,b.latest.make,b.latest.model,b.latest.vehicle_year].join(' '),undefined,{numeric:true}))}
