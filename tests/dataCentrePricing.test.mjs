import test from 'node:test'
import assert from 'node:assert/strict'
import {estimateLineCents,estimateTotals,estimateSource,estimateApprovedStandard,invoiceEntryRows,invoiceEntriesText,invoiceEntriesCsv,estimateDraftPayload,MAX_ESTIMATE_LINES} from '../src/lib/estimateModel.js'
import {buildPartsRows,groupRows,indexLabourStandards,findLabourStandard,approvedLabourChecklist,exactRegistrationKey,matchesPricingSearch} from '../src/lib/dataCentreModel.js'

const identity={registration:'152-D-12345',make:'Ford',model:'Transit',vehicle_year:2015,vehicle_match_status:'matched',currency:'EUR'}
const labour={...identity,id:'LAB1',document_kind:'invoice',label:'Wheel bearing replacement',repair_description:'Wheel bearing replacement',billed_hours:'1.5',hourly_rate:'60',charge_ex_vat:'90',actual_hours:'3',pricing_type:'hourly',invoice_number:'SYN-LAB',invoice_date:'2026-11-02'}
const sale={...identity,id:'SALE1',document_kind:'invoice',part_name:'Wheel bearing',quantity:'4',unit_sold_ex_vat:'97.56',unit_sold_inc_vat:'110.73',invoice_vat_rate:'13.5',invoice_number:'SYN-SALE',sale_date:'2026-11-02'}
const purchase={...identity,id:'P1',document_kind:'invoice',part_name:'Wheel bearing',supplier:'Synthetic supplier',supplier_part_number:'BEARING-S1',quantity:'3',unit_cost_ex_vat:'50',unit_cost_inc_vat:'61.50',recommended_retail:'100',retail_vat_included:true,purchase_date:'2026-10-25'}
const link={purchase_id:purchase.id,sale_id:sale.id,matched_quantity:'2',match_method:'manual',match_evidence:'Synthetic verified invoice reference'}
const item=(kind,quantity,price,id=kind)=>({id,kind,quantity,price,description:'Synthetic item',source:'Manual entry'})
const blank={make:'',model:'',year:'',customer:'',registration:'',search:''}

test('historical net selling price defaults to one unit rather than historic quantity',()=>{
  const entry=estimateSource(sale,'parts')
  assert.equal(entry.quantity,'1');assert.equal(entry.price,'97.56')
  assert.deepEqual(estimateTotals([entry],'13.5'),{labourCents:0,partsCents:9756,subtotalCents:9756,vatCents:1317,totalCents:11073})
})
test('multiple units: VAT on total net, not multiply rounded gross prices',()=>{
  const entry={...estimateSource(sale,'parts'),quantity:'2'}
  assert.equal(estimateTotals([entry],'13.5').totalCents,22146)
  assert.equal(estimateTotals([entry],'23').totalCents,24000)
  assert.equal(estimateTotals([entry],'0').totalCents,19512)
})
test('mixed labour and parts quote subtotal and explicitly entered rate',()=>{
  const lines=[estimateSource(labour,'labour'),{...estimateSource(sale,'parts'),quantity:'2'}]
  assert.deepEqual(estimateTotals(lines,'13.5'),{labourCents:9000,partsCents:19512,subtotalCents:28512,vatCents:3849,totalCents:32361})
  assert.equal(estimateTotals(lines,'').totalCents,null)
  assert.equal(estimateTotals(lines,'101').vatCents,null)
})
test('historical example 357.48 net produces 405.74 inclusive at 13.5%',()=>{
  assert.equal(estimateTotals([item('parts','1','357.48')],'13.5').totalCents,40574)
})
test('fixed-point half-cent rounding and multiple fraction inputs',()=>{
  assert.equal(estimateLineCents(item('parts','0.0001','50')),1)
  assert.equal(estimateLineCents(item('labour','0.3333','3')),100)
  assert.equal(estimateLineCents(item('labour','1.25','67.89')),8486)
  assert.equal(estimateTotals([item('parts','1','0.01')],'50').vatCents,1)
  assert.equal(estimateLineCents(item('parts','1','0')),0)
})
test('invalid inputs never calculate or export',()=>{
  for(const [q,p] of [['0','1'],['-1','1'],['1e2','1'],['1.00001','2'],['1','-2'],['1','100001'],['10001','2'],[true,'1'],['1',false],['1','']]){
    const line=item('parts',q,p)
    assert.equal(estimateLineCents(line),null)
    assert.equal(estimateTotals([line],'13.5'),null)
    assert.equal(invoiceEntryRows([line]),null)
  }
  assert.equal(estimateLineCents(item('other','1','10')),null)
  assert.equal(estimateTotals([],'13.5'),null)
})
test('max quotation row count prevents oversized totals and exports',()=>{
  const good=Array.from({length:MAX_ESTIMATE_LINES},(_,i)=>item('parts','10000','100000',String(i)))
  assert.equal(estimateTotals(good,'23').subtotalCents,1e13)
  assert.equal(estimateTotals([...good,item('parts','1','1')],'13.5'),null)
  assert.equal(invoiceEntryRows([...good,item('parts','1','1')]),null)
})
test('only explicit internally consistent hourly charges are quick-added',()=>{
  const entry=estimateSource(labour,'labour')
  assert.equal(entry.quantity,'1.5');assert.equal(entry.price,'60.00')
  assert.match(entry.source,/Historical billed labour/)
  for(const patch of [{pricing_type:'unknown'},{charge_ex_vat:90.01},{hourly_rate:0},{guide_excluded:true},{vehicle_match_status:'conflict'},{registration:'INVALID'},{currency:'GBP'}])
    assert.equal(estimateSource({...labour,...patch},'labour'),null)
})
test('RRP and cost are never used as selling price, and conflict or bad VAT history is held',()=>{
  assert.equal(estimateSource(purchase,'parts'),null)
  assert.equal(estimateSource({...sale,unit_sold_ex_vat:null,recommended_retail:'120'},'parts'),null)
  for(const patch of [{unit_sold_inc_vat:'110.74'},{vehicle_match_status:'unassigned'},{model:'Unknown'},{document_kind:'credit_note'},{registration:'152/D/12345'},{currency:'USD'}])
    assert.equal(estimateSource({...sale,...patch},'parts'),null)
  assert.ok(estimateSource({...sale,invoice_vat_rate:null,unit_sold_inc_vat:null},'parts'))
  assert.equal(estimateSource({...sale,part_name:'Front brake pad set'},'parts').description,'Front brake pad set')
})
test('approved hours are explicit, not inferred from approved checklist or actual time',()=>{
  const standard={id:'STD1',decision:'approved',make:'Ford',model:'Transit',repair_description:labour.repair_description,standard_hours:'1.25',vehicle_year:null,approved_on:'2026-12-17'}
  const selected=findLabourStandard(labour,indexLabourStandards([standard]))
  const entry=estimateApprovedStandard(labour,selected)
  assert.equal(entry.quantity,'1.25')
  assert.equal(entry.price,'')
  assert.equal(estimateLineCents(entry),null)
  assert.equal(estimateLineCents({...entry,price:'60'}),7500)
  assert.equal(findLabourStandard({...labour,model:'Transit Connect'},indexLabourStandards([standard])),null)
  assert.equal(estimateApprovedStandard(labour,{...standard,vehicle_year:2017}),null)
  assert.equal(estimateApprovedStandard(labour,{...standard,decision:'withdrawn'}),null)
  assert.equal(findLabourStandard(labour,indexLabourStandards([standard,{...standard,id:'STD2',vehicle_year:2015,decision:'withdrawn'}])),null)
})
test('checklist approval is a separate historical record',()=>{
  const review={decision:'approved_as_presented',approved_on:'2026-12-17',task_count:493}
  assert.deepEqual(approvedLabourChecklist([review]),review)
  assert.equal(approvedLabourChecklist([{...review,decision:'pending'}]),null)
  assert.equal(approvedLabourChecklist([review,{...review,decision:'withdrawn',approved_on:'2026-12-18'}]),null)
  assert.equal(findLabourStandard(labour,indexLabourStandards([])),null)
})
test('invoice exports exact excluding-VAT fields and safe text',()=>{
  const lines=[{...item('labour','1.2500','60'),description:'=1+1',source:'PRIVATE COST €50'},
    {...item('parts','2','97.56'),description:'Bearing, "front"'}]
  const rows=invoiceEntryRows(lines)
  assert.deepEqual(rows[0],{type:'Labour',description:"'=1+1",quantity:'1.25',unitPrice:'60.00',linePrice:'75.00'})
  assert.equal(invoiceEntriesText(lines,'parts'),'"Bearing, ""front"""\t2\t97.56')
  const csv=invoiceEntriesCsv(lines)
  assert.ok(csv.includes('Unit price excl. VAT (EUR)'));assert.ok(csv.includes('"Bearing, ""front"""'))
  assert.ok(!csv.includes('PRIVATE COST'));assert.ok(!csv.includes('13.5'))
  assert.equal(invoiceEntryRows([{...item('parts','1','1'),description:'\t\n'}]),null)
  assert.equal(invoiceEntryRows([{...item('parts','1','1'),description:'\uFF1D 1+1'}])[0].description[0],"'")
})
test('private incomplete drafts remain distinct from valid exports',()=>{
  const incomplete={...item('parts','1',''),description:''}
  const payload=estimateDraftPayload([incomplete],'Ford Transit','')
  assert.ok(payload)
  assert.equal(estimateTotals(payload.lines,''),null)
  assert.equal(estimateDraftPayload([incomplete,incomplete],'',''),null)
  assert.equal(estimateDraftPayload([incomplete],'x'.repeat(161),''),null)
})
test('registration normalisation excludes punctuation, lookalikes and missing numbers',()=>{
  assert.equal(exactRegistrationKey(' 152 d 12345 '),'152D12345')
  for(const reg of ['152/D/12345','152_D12345','152–D12345','152\tD12345','123456','UNKNOWN','152D１２３４５'])
    assert.equal(exactRegistrationKey(reg),null)
})
test('verified link respects partial quantity and retains remaining sale',()=>{
  const rows=buildPartsRows([purchase],[sale],[link])
  assert.equal(rows[0].sales[0].matched_quantity,2)
  assert.equal(rows.find(r=>r.kind==='sale-only').unmatched_quantity,2)
  assert.equal(rows[0].quantity,'3')
})
test('unverified or inconsistent links never combine unrelated prices',()=>{
  for(const [p,s,m] of [
    [purchase,sale,{...link,match_method:'suggested'}],
    [purchase,sale,{...link,match_evidence:''}],
    [purchase,sale,{...link,matched_quantity:null}],
    [purchase,sale,{...link,matched_quantity:'4'}],
    [purchase,{...sale,registration:'152D99999'},link],
    [purchase,{...sale,model:'Transit Connect'},link],
    [purchase,{...sale,make:'Nissan'},link],
    [purchase,{...sale,vehicle_year:2016},link],
    [purchase,{...sale,currency:'GBP'},link],
    [purchase,{...sale,part_name:'ABS sensor'},link],
    [{...purchase,part_name:'Front brake pad set'},{...sale,part_name:'Front brake pads'},link],
    [purchase,{...sale,sale_date:'2026-10-24'},link],
    [purchase,{...sale,vehicle_match_status:'conflict'},link],
    [purchase,{...sale,quantity:null},link]
  ]){
    const rows=buildPartsRows([p],[s],[m]);assert.equal(rows[0].sales.length,0);assert.ok(rows.some(x=>x.kind==='sale-only'))
  }
})
test('duplicate pair and over-allocation are held, exact fractional quantity can allocate fully',()=>{
  const second={...sale,id:'SALE2'}
  let rows=buildPartsRows([purchase],[sale,second],[link,{...link,sale_id:second.id}])
  assert.equal(rows[0].sales.length,0)
  rows=buildPartsRows([purchase],[sale],[link,link]);assert.equal(rows[0].sales.length,0)
  const p={...purchase,quantity:'0.3'},s={...sale,quantity:'0.1'},s2={...sale,id:'SALE2',quantity:'0.2'}
  rows=buildPartsRows([p],[s,s2],[{...link,matched_quantity:'0.1'},{...link,sale_id:'SALE2',matched_quantity:'0.2'}])
  assert.equal(rows.length,1);assert.equal(rows[0].sales.length,2)
})
test('distinct models, currencies, supplier part identifiers and unknown vehicles stay separate',()=>{
  const purchases=[purchase,{...purchase,id:'P2',model:'Transit Connect'},{...purchase,id:'P3',supplier_part_number:'BEARING-S2'},
    {...purchase,id:'P4',supplier:'Other supplier'},{...purchase,id:'P5',currency:'GBP'},
    {...purchase,id:'P6',vehicle_match_status:'conflict'},{...purchase,id:'P7',supplier_part_number:null}]
  const rows=buildPartsRows(purchases,[],[])
  const groups=groupRows(rows,blank,'parts')
  assert.equal(groups.length,7)
  assert.equal(groupRows(rows,{...blank,make:'Ford',model:'Transit Connect'},'parts').length,1)
  assert.ok(matchesPricingSearch(rows[0],'BEARING-S1'))
})
test('only positive invoice records are in parts guide; credit notes are separate',()=>{
  const rows=buildPartsRows([purchase,{...purchase,id:'CREDIT',document_kind:'credit_note'}],[sale],[])
  assert.equal(rows.length,2)
  assert.ok(!rows.some(r=>r.id==='CREDIT'))
})
test('unknown vehicle years do not merge unrelated registrations',()=>{
  const rows=buildPartsRows([{...purchase,vehicle_year:null},{...purchase,id:'P2',vehicle_year:null,registration:'151-D-55555'}],[],[])
  assert.equal(groupRows(rows,blank,'parts').length,2)
})
