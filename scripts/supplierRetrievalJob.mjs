// Pure helpers for the controlled administrative Xero retrieval task.
// This module contains no credentials, network calls or automatic registration/posting.
import {parseWindsorSupplierPull,syncRunPayload} from '../src/lib/supplierMonthlySync.js'
export const DZ_XERO_ACCOUNT='afd9d182-7e5b-4648-b453-c56988e9180a'
export const XERO_SUPPLIER_FIELDS=Object.freeze(['account_id','data_fetched_at','invoices__invoiceid','invoices__type','invoices__invoicenumber','invoices__contact','invoices__datestring','invoices__currencycode','invoices__total','invoices__status','invoices__hasattachments'])
const monthPattern=/^20\d{2}-(0[1-9]|1[0-2])$/
export function dublinDate(now=new Date()){
  const p=Object.fromEntries(new Intl.DateTimeFormat('en-IE',{timeZone:'Europe/Dublin',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(now).map(x=>[x.type,x.value]));return `${p.year}-${p.month}-${p.day}`
}
export function closedSupplierPeriods(cycle=dublinDate().slice(0,7)){
  if(!monthPattern.test(cycle))throw Error('Invalid monthly cycle.')
  const [year,month]=cycle.split('-').map(Number)
  return [1,2].map(n=>{const first=new Date(Date.UTC(year,month-1-n,1)).toISOString().slice(0,10),through=new Date(Date.UTC(year,month-n,0)).toISOString().slice(0,10);return {cycle,month:first.slice(0,7),first,through}}).filter(p=>p.first>='2026-05-01')
}
export function supplierPullArgs(period){
  if(!period||!monthPattern.test(period.month)||period.first!==period.month+'-01'||typeof period.through!=='string'||!period.through.startsWith(period.month+'-'))throw Error('Invalid period.')
  return {connector:'xero',accounts:[DZ_XERO_ACCOUNT],fields:[...XERO_SUPPLIER_FIELDS],date_from:period.first,date_to:period.through,filters:[['invoices__type','eq','ACCPAY']],reasoning:'Retrieve monthly supplier metadata into the protected review queue'}
}
export function prepareRetrievalAttempt({period,attempt=1,kind='monthly',pilotDay,source}){
  supplierPullArgs(period)
  if(!Number.isInteger(attempt)||attempt<1||attempt>3)throw Error('Invalid retrieval attempt number.')
  let slot
  if(kind==='monthly'){
    if(!closedSupplierPeriods(period.cycle).some(p=>p.month===period.month&&p.first===period.first&&p.through===period.through))throw Error('Scheduled retrieval requires a preceding closed month.')
    slot=period.cycle
  }else if(kind==='pilot'&&typeof pilotDay==='string'&&/^20\d{2}-\d{2}-\d{2}$/.test(pilotDay)){slot=pilotDay}else throw Error('Invalid retrieval mode.')
  const base={attemptKey:`${kind}:${slot}:${period.month}:${attempt}`,account:DZ_XERO_ACCOUNT,first:period.first,through:period.through}
  const failure=outcome=>({...base,outcome,count:null,times:null,rows:null})
  if(!source)return failure('unavailable')
  if(source.isError===true)return failure('provider_error')
  const response=source.structuredContent??source
  if(response.status==='pending')return failure('pending')
  if(response.status!=='done')return failure('provider_error')
  try{
    const pull=parseWindsorSupplierPull(response,{accountId:DZ_XERO_ACCOUNT,month:period.month,through:period.through}),payload=syncRunPayload(pull)
    return {...base,outcome:payload.p_count===0?'empty':'completed',count:payload.p_count,times:payload.p_times,rows:payload.p_rows}
  }catch{return failure('invalid_response')}
}
// Tool SQL transport: dollar-quote every scalar/JSON value with a delimiter absent from the value.
// The only executable SQL is this fixed administrative audit call. Never concatenate free-form SQL.
function literal(v,type){if(v===null)return `NULL::${type}`;const data=type==='jsonb'?JSON.stringify(v):String(v);let i=0,tag;do{tag=`$dz_value_${i++}$`}while(data.includes(tag));return `${tag}${data}${tag}::${type}`}
export function retrievalAuditSql(a){
  if(!a||!['completed','empty','pending','provider_error','invalid_response','unavailable'].includes(a.outcome)||a.account!==DZ_XERO_ACCOUNT)throw Error('Invalid retrieval audit request.')
  const args=[literal(a.attemptKey,'text'),literal(a.account,'uuid'),literal(a.first,'date'),literal(a.through,'date'),literal(a.outcome,'text'),literal(a.count,'integer'),literal(a.times,'jsonb'),literal(a.rows,'jsonb')]
  return `select data_centre_private.record_supplier_retrieval_attempt(${args.join(',')}) as receipt;`
}
export function verifyRetrievalReceipt(r,a){
  if(!r||!['recorded','already_recorded'].includes(r.status)||r.attempt_key!==a.attemptKey||r.outcome!==a.outcome||r.source_count!==a.count||r.source_coverage!=='unverified'||r.purchase_rows_written!==0)throw Error('Retrieval receipt not confirmed.')
  if(['completed','empty'].includes(a.outcome)?!r.sync_run_id:r.sync_run_id!==null)throw Error('Retrieval receipt link did not reconcile.')
  return r
}
