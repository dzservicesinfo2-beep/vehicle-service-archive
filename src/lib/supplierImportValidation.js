// Validates structured extraction output only. Never imports or modifies invoices.
// Monetary checks use fixed-point arithmetic and preserve the original extracted values.
import {validateSupplierHandoff} from './supplierReviewHandoff.js'
const MAX_DOCUMENTS=1000, MAX_LINES=10000, MAX_LINES_PER_DOCUMENT=300
export const importLineTypes=['part','surcharge','delivery','labour','overhead','discount','other']
const text=v=>typeof v==='string'?v.trim():''
const norm=v=>text(v).toLowerCase().replace(/\s+/g,' ')
const invoiceKey=(supplier,number)=>norm(supplier)&&norm(number)?JSON.stringify([norm(supplier),norm(number)]):''
const sourceKey=r=>text(r.source_system)&&text(r.source_document_id)?JSON.stringify([norm(r.source_system),text(r.source_document_id)]):''
const isObject=v=>!!v&&typeof v==='object'&&!Array.isArray(v)
const validDate=v=>{
  if(!/^\d{4}-\d{2}-\d{2}$/.test(text(v)))return false
  const d=new Date(v+'T00:00:00Z')
  return Number.isFinite(d.getTime())&&d.toISOString().slice(0,10)===v
}
const validRegistration=v=>{
  const r=text(v).toUpperCase().replace(/[^A-Z0-9]/g,'')
  return r.length>=5&&r.length<=15&&/[A-Z]/.test(r)&&/\d/.test(r)
}
// Accept decimal strings or safely representable decimal numbers, no scientific notation/currency symbols.
function scaled(value,places,maxWhole=100000000){
  if(typeof value!=='string'&&typeof value!=='number')return null
  const s=String(value).trim()
  if(!new RegExp('^-?(?:\\d+(?:\\.\\d{1,'+places+'})?|\\.\\d{1,'+places+'})$').test(s)||Math.abs(Number(s))>maxWhole)return null
  const neg=s.startsWith('-'),[whole,frac='']=s.replace(/^-/,'').split('.')
  return (neg?-1n:1n)*(BigInt(whole||'0')*10n**BigInt(places)+BigInt((frac+'0'.repeat(places)).slice(0,places)||'0'))
}
const cents=v=>scaled(v,2)
const decimal=v=>scaled(v,4)
function roundDivision(n,d){
  if(d<=0n)throw Error('Invalid denominator')
  return n<0n?-((-n+d/2n)/d):(n+d/2n)/d
}
const sum=(values)=>values.reduce((a,b)=>a+b,0n)
function addIndex(map,key,value){if(!key)return;const list=map.get(key)||[];list.push(value);map.set(key,list)}
const issue=(severity,code,message,line_ref)=>({severity,code,message,...(line_ref?{line_ref}: {})})
function compareMoney(issues,fileCode,label,a,b,ref){
  if(a===null||b===null||a===b)return
  issues.push(issue(a-b===1n||b-a===1n?'review':'error',fileCode,label+(a-b===1n||b-a===1n?' differs by one cent; confirm rounding in the original.':' does not reconcile with the extracted values.'),ref))
}
function requiredText(issues,value,field,max,ref){
  if(!text(value)||text(value).length>max)issues.push(issue('error','invalid_'+field,field.replace(/_/g,' ')+' is missing or exceeds '+max+' characters.',ref))
}
function checkLine(raw,index,kind,issues,seen){
  if(!isObject(raw)){issues.push(issue('error','invalid_line','Line '+(index+1)+' is not a structured record.'));return null}
  const ref=text(raw.line_ref)||'#'+(index+1)
  requiredText(issues,raw.line_ref,'line_ref',180,ref)
  if(text(raw.line_ref)&&seen.has(text(raw.line_ref)))issues.push(issue('error','duplicate_line_ref','Repeated source line reference in the same invoice.',ref))
  seen.add(text(raw.line_ref))
  requiredText(issues,raw.description,'description',1000,ref)
  const type=text(raw.line_type)
  if(!importLineTypes.includes(type))issues.push(issue('error','invalid_line_type','Classify the line as a part, surcharge, delivery, labour, overhead, discount or other.',ref))
  // "Other" remains review-only; non-part lines are still included in document reconciliation.
  if(type==='other')issues.push(issue('review','unclassified_line','Review the non-part classification.',ref))
  const quantity=decimal(raw.quantity),unit=decimal(raw.unit_ex_vat),rate=decimal(raw.vat_rate),
    net=cents(raw.line_ex_vat),vat=cents(raw.line_vat),gross=cents(raw.line_inc_vat)
  if(quantity===null||quantity<=0n)issues.push(issue('error','invalid_quantity','Quantity must be a positive decimal (up to four places).',ref))
  if(unit===null)issues.push(issue('error','invalid_unit_price','Unit price excl. VAT must be an explicit decimal.',ref))
  if(rate===null||rate<0n||rate>1000000n)issues.push(issue('error','invalid_vat_rate','Explicit VAT rate must be between 0 and 100%.',ref))
  if(net===null||vat===null||gross===null)issues.push(issue('error','invalid_line_totals','Line net, VAT and gross totals must be explicit, with no more than two decimal places.',ref))
  let discount=0n
  if(raw.line_discount_ex_vat!==undefined&&raw.line_discount_ex_vat!==null){
    discount=cents(raw.line_discount_ex_vat)
    if(discount===null||discount<0n)issues.push(issue('error','invalid_line_discount','Line discount must be a non-negative explicit monetary value.',ref))
    else if(discount>0n)issues.push(issue('review','line_discount','Confirm the effective per-unit purchase cost after the line discount.',ref))
  }
  if(quantity!==null&&quantity>0n&&unit!==null&&discount!==null&&net!==null)
    compareMoney(issues,'line_quantity_price','Quantity × unit price less line discount',roundDivision(quantity*unit,1000000n)-discount,net,ref)
  if(net!==null&&rate!==null&&rate>=0n&&rate<=1000000n&&vat!==null)
    compareMoney(issues,'line_vat_rate','Line VAT at the recorded rate',roundDivision(net*rate,1000000n),vat,ref)
  if(net!==null&&vat!==null&&gross!==null)compareMoney(issues,'line_gross','Line net plus VAT',net+vat,gross,ref)
  if(kind==='invoice'&&type!=='discount'&&[unit,net,vat,gross].some(v=>v!==null&&v<0n))
    issues.push(issue('review','negative_invoice_line','Negative non-discount amounts need original-document review.',ref))
  if(type==='discount'&&kind==='invoice'&&net!==null&&net>0n)
    issues.push(issue('review','positive_discount','A positive discount line needs original-document review.',ref))
  if(type==='part'){
    if(net===0n||unit===0n)issues.push(issue('review','zero_part_cost','Zero part cost needs original-document review before pricing use.',ref))
    if(!validRegistration(raw.registration))issues.push(issue('review','unassigned_registration','Vehicle registration is missing or unsuitable; do not infer a vehicle.',ref))
    if(!text(raw.make)||!text(raw.model))issues.push(issue('review','vehicle_not_identified','Make/model not recorded; resolve against the Service Archive later.',ref))
    if(raw.vehicle_year!==undefined&&raw.vehicle_year!==null&&(!Number.isInteger(raw.vehicle_year)||raw.vehicle_year<1886||raw.vehicle_year>2200))
      issues.push(issue('review','vehicle_year_invalid','Vehicle year is unverified or invalid.',ref))
    if(raw.recommended_retail!==undefined&&raw.recommended_retail!==null){
      const rrp=decimal(raw.recommended_retail)
      if(rrp===null||rrp<0n)issues.push(issue('error','invalid_rrp','Recorded retail price is invalid.',ref))
      if(typeof raw.retail_vat_included!=='boolean')issues.push(issue('review','rrp_vat_unknown','Retail price VAT basis is not recorded; do not assume.',ref))
    }
    if(!text(raw.part_number))issues.push(issue('info','part_number_missing','No supplier part number was extracted.',ref))
  }
  return {ref,type,net,vat,gross}
}
export function validateSupplierBatch(batch,documents=[],purchases=[]){
  const batchIssues=[]
  if(!isObject(batch)||batch.schema_version!==1||!Array.isArray(batch.invoices)){
    return {results:[],batchIssues:[issue('error','invalid_batch','Expected schema_version 1 and an invoices array.')]}
  }
  const invoices=batch.invoices
  if(!invoices.length||invoices.length>MAX_DOCUMENTS||invoices.reduce((n,r)=>n+(Array.isArray(r?.lines)?r.lines.length:0),0)>MAX_LINES)
    return {results:[],batchIssues:[issue('error','batch_limit','Use 1–1,000 invoices and no more than 10,000 lines per batch.')]}
  const handoff=validateSupplierHandoff(batch,documents)
  if(handoff.issues.length)return {results:[],batchIssues:handoff.issues}
  const byInvoice=new Map(),bySource=new Map(),byHash=new Map(),metaByInvoice=new Map(),metaById=new Map(),priorByInvoice=new Map(),priorBySource=new Map()
  for(const [i,r] of invoices.entries()){
    if(!isObject(r))continue
    addIndex(byInvoice,invoiceKey(r.supplier,r.invoice_number),i)
    addIndex(bySource,sourceKey(r),i)
    if(/^[a-f0-9]{64}$/i.test(text(r.source_sha256)))addIndex(byHash,text(r.source_sha256).toLowerCase(),i)
  }
  for(const d of documents){addIndex(metaByInvoice,invoiceKey(d.supplier,d.invoice_number),d);if(d.xero_invoice_id)metaById.set(String(d.xero_invoice_id),d)}
  for(const p of purchases){addIndex(priorByInvoice,invoiceKey(p.supplier,p.invoice_number),p);addIndex(priorBySource,sourceKey(p),p)}
  const results=invoices.map((input,i)=>{
    const issues=[]
    if(!isObject(input))return {index:i,invoice:null,issues:[issue('error','invalid_invoice','Invoice is not a structured record.')],status:'blocked',partLines:0,nonPartLines:0,metadataMatches:0}
    const r=input,key=invoiceKey(r.supplier,r.invoice_number),src=sourceKey(r),hash=text(r.source_sha256).toLowerCase()
    for(const [field,max] of [['supplier',250],['invoice_number',180],['source_document_id',250],['source_file_name',400]])requiredText(issues,r[field],field,max)
    if(!['hubdoc','xero','manual_original'].includes(r.source_system))issues.push(issue('error','invalid_source_system','Identify the source system: hubdoc, xero or manual_original.'))
    if(!/^[a-f0-9]{64}$/.test(hash))issues.push(issue('error','missing_fingerprint','A SHA-256 fingerprint from the original file is required.'))
    if(!validDate(r.invoice_date))issues.push(issue('error','invalid_invoice_date','Invoice date must be a valid YYYY-MM-DD date.'))
    if(!/^[A-Z]{3}$/.test(text(r.currency)))issues.push(issue('error','invalid_currency','Explicit three-letter currency is required.'))
    if(!['invoice','credit_note'].includes(r.document_kind))issues.push(issue('error','invalid_document_kind','Identify the document as an invoice or credit note.'))
    if(r.document_kind==='credit_note')issues.push(issue('review','credit_note','Credit notes are reviewed separately and excluded from the positive purchase price guide.'))
    if((byHash.get(hash)||[]).length>1)issues.push(issue('error','duplicate_file','The same original-file fingerprint occurs more than once in this batch.'))
    if(src&&(bySource.get(src)||[]).length>1)issues.push(issue('error','duplicate_source_document','The same source document ID occurs more than once in this batch.'))
    if(key&&(byInvoice.get(key)||[]).length>1)issues.push(issue('review','repeated_supplier_invoice','Supplier and invoice number repeat in this batch; do not assume copies are unique invoices.'))
    const explicit=r.source_system==='xero'&&metaById.get(text(r.source_document_id))
    const candidates=explicit?[explicit]:(metaByInvoice.get(key)||[])
    if(!candidates.length)issues.push(issue('review','no_metadata_match','No supplier-register record matches this supplier and invoice number.'))
    else if(candidates.length>1)issues.push(issue('review','ambiguous_metadata','Multiple supplier-register records match this invoice reference.'))
    // An explicit Xero ID does not suppress other duplicate reference records.
    if(explicit&&(metaByInvoice.get(key)||[]).length>1)issues.push(issue('review','duplicate_register_reference','Other register records share the same invoice reference.'))
    if(candidates.length===1){
      const d=candidates[0]
      if(d.possible_duplicate)issues.push(issue('review','register_duplicate_flag','The supplier register flags a possible duplicate.'))
      if(d.needs_reconciliation)issues.push(issue('review','register_reconciliation_flag','The register has a pending metadata change.'))
      if(invoiceKey(d.supplier,d.invoice_number)!==key||text(d.invoice_date)!==text(r.invoice_date)||text(d.currency)!==text(r.currency))
        issues.push(issue('review','metadata_identity_conflict','Supplier, invoice number, date or currency differs from the register.'))
      const stored=cents(d.invoice_total),printed=cents(r.invoice_total_inc_vat)
      if(stored===null)issues.push(issue('review','register_total_missing','Register total is missing or invalid.'))
      else if(printed!==null&&stored!==printed)issues.push(issue('review','metadata_total_conflict','Printed gross total differs from the recorded Xero total.'))
    }
    const prior=new Set([...(priorByInvoice.get(key)||[]),...(priorBySource.get(src)||[])].map(p=>p.id||p.source_key||p))
    if(prior.size)issues.push(issue('review','existing_purchase_evidence','Purchase lines already exist for this reference or source document. Reconcile before importing again.'))
    const invoiceNet=cents(r.invoice_total_ex_vat),invoiceVat=cents(r.invoice_total_vat),invoiceGross=cents(r.invoice_total_inc_vat)
    if([invoiceNet,invoiceVat,invoiceGross].some(v=>v===null))issues.push(issue('error','invalid_invoice_totals','Printed invoice net, VAT and gross totals are required with no more than two decimal places.'))
    else{
      compareMoney(issues,'invoice_gross','Printed invoice net plus VAT',invoiceNet+invoiceVat,invoiceGross)
      if(r.document_kind==='invoice'&&[invoiceNet,invoiceVat,invoiceGross].some(v=>v<0n))issues.push(issue('review','negative_invoice_total','Negative invoice totals require document-type review.'))
    }
    let parsed=[]
    if(!Array.isArray(r.lines)||!r.lines.length||r.lines.length>MAX_LINES_PER_DOCUMENT)issues.push(issue('error','invoice_line_limit','An invoice must contain 1–300 extracted lines, including charges and discounts.'))
    else{
      const seen=new Set(),lineSignatures=new Set()
      parsed=r.lines.map((line,j)=>{
        const checked=checkLine(line,j,r.document_kind,issues,seen)
        if(checked&&checked.type==='part'){
          const signature=JSON.stringify([norm(line.description),norm(line.part_number),norm(line.registration),checked.net?.toString(),checked.vat?.toString(),checked.gross?.toString(),decimal(line.quantity)?.toString()])
          if(lineSignatures.has(signature))issues.push(issue('review','repeated_part_values','Another distinct source line has the same part and amounts; check for repeated extraction.',checked.ref))
          lineSignatures.add(signature)
        }
        return checked
      })
      if(parsed.every(l=>l&&l.net!==null&&l.vat!==null&&l.gross!==null)){
        compareMoney(issues,'invoice_net_sum','Printed net total versus sum of lines',sum(parsed.map(l=>l.net)),invoiceNet)
        compareMoney(issues,'invoice_vat_sum','Printed VAT total versus sum of lines',sum(parsed.map(l=>l.vat)),invoiceVat)
        compareMoney(issues,'invoice_total_sum','Printed gross total versus sum of lines',sum(parsed.map(l=>l.gross)),invoiceGross)
      }
    }
    const partLines=parsed.filter(l=>l?.type==='part').length,nonPartLines=parsed.filter(l=>l&&l.type!=='part').length
    const status=issues.some(x=>x.severity==='error')?'blocked':issues.some(x=>x.severity==='review')?'review':partLines?'validation_passed':'non_parts'
    return {index:i,invoice:r,issues,status,partLines,nonPartLines,metadataMatches:candidates.length,existingPurchases:prior.size}
  })
  return {results,batchIssues,...(handoff.summary?{handoff:handoff.summary}:{})}
}
export function supplierValidationSummary(report){
  const results=report?.results||[]
  return {invoices:results.length,passed:results.filter(r=>r.status==='validation_passed').length,review:results.filter(r=>r.status==='review').length,
    blocked:results.filter(r=>r.status==='blocked').length,nonParts:results.filter(r=>r.status==='non_parts').length,
    partLines:results.reduce((n,r)=>n+r.partLines,0),nonPartLines:results.reduce((n,r)=>n+r.nonPartLines,0)}
}
// Synthetic schema example only. The hash is a placeholder and is not evidence of an original file.
export const supplierExtractionExample={schema_version:1,invoices:[{
  supplier:'Example supplier',invoice_number:'EXAMPLE-001',invoice_date:'2026-07-20',currency:'EUR',document_kind:'invoice',
  source_system:'hubdoc',source_document_id:'EXAMPLE-DOCUMENT',source_file_name:'example.pdf',source_sha256:'0123456789abcdef'.repeat(4),
  invoice_total_ex_vat:'120.00',invoice_total_vat:'27.60',invoice_total_inc_vat:'147.60',
  lines:[{line_ref:'page-1-line-1',line_type:'part',description:'Example replacement part',part_number:'EXAMPLE-PART',registration:'241-D-12345',make:'Ford',model:'Transit',vehicle_year:2024,quantity:'2',unit_ex_vat:'50.00',vat_rate:'23',line_ex_vat:'100.00',line_vat:'23.00',line_inc_vat:'123.00'},
    {line_ref:'page-1-line-2',line_type:'surcharge',description:'Example separately billed charge',quantity:'1',unit_ex_vat:'20.00',vat_rate:'23',line_ex_vat:'20.00',line_vat:'4.60',line_inc_vat:'24.60'}]
}]}

