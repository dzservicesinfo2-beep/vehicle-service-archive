function valueKm(value,unit) {
  if(value === null || value === undefined || value === '') return null
  const n=Number(value)
  if(!Number.isFinite(n)||n<0)return null
  const u=String(unit||'').trim().toLowerCase()
  if(u==='km'||u==='kilometres'||u==='kilometers')return n
  if(u==='miles'||u==='mi'||u==='mile')return n*1.609344
  return null
}

function dateKey(value) {
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value))return null
  const ms=Date.parse(value+'T00:00:00Z')
  return Number.isFinite(ms)&&new Date(ms).toISOString().slice(0,10)===value?ms/86400000:null
}

function localToday() {
  const d=new Date()
  return [d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-')
}

function hasOilWork(visit) {
  const text=[visit.repairs_report,visit.completion_summary].filter(Boolean).join('\n')
  // Only positive wording in work performed or a recorded oil + oil filter combination.
  // Never infer an oil change from the entry report or from a generic completed job.
  const positive=/(?:\b(?:changed|replaced|renewed)\s+(?:the\s+)?(?:engine\s+)?oil\b|\b(?:engine\s+)?oil\s+(?:was\s+)?(?:changed|replaced|renewed)\b|\b(?:engine\s+)?oil\s+change\s+(?:completed|done|carried out|performed)\b|\b(?:completed|performed|carried out)\s+(?:an?\s+)?(?:engine\s+)?oil\s+change\b)/i
  const parts=visit.repair_parts||''
  const negative=/(?:\b(?:no|not|never|without|declined|refused|required|recommended|pending|due|needs?)\b.{0,30}\boil\b|\boil\b.{0,35}\b(?:not|declined|refused|required|recommended|pending|due|needed)\b)/i
  return !negative.test(text)&&(positive.test(text)||(/\bengine oil\b/i.test(parts)&&/\boil filter\b/i.test(parts)))
}

export function buildReminderRecords(reminders,visits,today=localToday()) {
  const now=dateKey(today)
  const byId=new Map(visits.map(v=>[String(v.id),v]))
  const byReg=new Map()
  const key=v=>String(v.registration||'').trim().toUpperCase()
  for(const v of visits) {
    if(!key(v)||dateKey(v.service_date)===null||dateKey(v.service_date)>now)continue
    if(!byReg.has(key(v)))byReg.set(key(v),[])
    byReg.get(key(v)).push(v)
  }
  for(const list of byReg.values())list.sort((a,b)=>dateKey(b.service_date)-dateKey(a.service_date))
  const groups=new Map()
  for(const r of reminders) {
    if(!groups.has(key(r)))groups.set(key(r),[])
    groups.get(key(r)).push(r)
  }
  const output=[]
  for(const [reg,group] of groups) {
    const history=byReg.get(reg)||[]
    const linked=group.filter(r=>r.source_service_visit_id!=null&&byId.has(String(r.source_service_visit_id)))
    const sourceFor=r=>r.source_service_visit_id==null?null:byId.get(String(r.source_service_visit_id))||null
    const hasSchedule=v=>v.next_service_due_date!=null&&v.next_service_due_date!==''||v.next_service_due_mileage!=null&&v.next_service_due_mileage!==''
    const latestOil=history.find(v=>v.job_status==='Completed'&&(hasOilWork(v)||hasSchedule(v)||linked.some(r=>String(r.source_service_visit_id)===String(v.id)&&/oil/i.test(r.reminder_type||''))))
    const activeCandidates=group.filter(r=>{
      const s=sourceFor(r)
      return s&&latestOil&&String(s.id)===String(latestOil.id)
    })
    // Prefer the newest row for the latest oil-service cycle, including manually completed rows.
    activeCandidates.sort((a,b)=>{
      const ta=Date.parse(a.created_at||''),tb=Date.parse(b.created_at||'')
      if(Number.isFinite(ta)&&Number.isFinite(tb)&&ta!==tb)return tb-ta
      return String(b.id).localeCompare(String(a.id),'en',{numeric:true})
    })
    const current=activeCandidates[0]
    for(const r of group) {
      const source=sourceFor(r)
      const result={...r,reminderState:'Review',reason:'',overdue:false,dueNow:false,daysRemaining:null,kmRemaining:null}
      if(r.status==='Completed'){
        result.reminderState='Completed'
        result.reason='Reminder completed'
      }else if(r.status!=='Open'){
        result.reason='Unknown reminder status'
      }else if(!source||key(source)!==reg){
        result.reason='Original service visit could not be verified'
      }else if(source.job_status!=='Completed'){
        result.reason='Original service visit is not completed'
      }else if(latestOil&&String(source.id)!==String(latestOil.id)&&dateKey(source.service_date)<=dateKey(latestOil.service_date)){
        result.reminderState='Superseded'
        result.reason='A newer completed oil-service record exists'
      }else if(!latestOil||String(source.id)!==String(latestOil.id)){
        result.reason='Oil-service schedule could not be verified'
      }else if(current&&String(current.id)!==String(r.id)){
        result.reminderState='Superseded'
        result.reason='A newer reminder exists for this service'
      }else {
        const sourceDay=dateKey(source.service_date)
        const dueDay=dateKey(r.due_date)
        const dueKm=valueKm(r.due_mileage,r.due_mileage_unit)
        const serviceKm=valueKm(source.mileage,source.mileage_unit)
        const latestMileage=history.find(v=>dateKey(v.service_date)>=sourceDay&&valueKm(v.mileage,v.mileage_unit)!==null)
        const currentKm=latestMileage?valueKm(latestMileage.mileage,latestMileage.mileage_unit):null
        const hasDate=r.due_date!=null&&r.due_date!==''
        const hasMileage=r.due_mileage!=null&&r.due_mileage!==''
        const validDate=dueDay!==null&&sourceDay!==null&&dueDay>sourceDay
        const validMileage=dueKm!==null&&(serviceKm===null||dueKm>serviceKm)
        const invalid=(hasDate&&!validDate)||(hasMileage&&!validMileage)
        result.daysRemaining=validDate?dueDay-now:null
        result.kmRemaining=validMileage&&currentKm!==null?dueKm-currentKm:null
        const dateDue=result.daysRemaining!==null&&result.daysRemaining<=0
        const mileageDue=result.kmRemaining!==null&&result.kmRemaining<=0
        result.dueNow=dateDue||mileageDue
        result.overdue=(dateDue&&result.daysRemaining<0)||(mileageDue&&result.kmRemaining<0)
        if(result.dueNow){
          result.reminderState=result.overdue?'Overdue':'Due'
          result.reason=[dateDue?'Date reached':null,mileageDue?'Recorded mileage reached':null].filter(Boolean).join(' and ')
        }else if(invalid||(!validDate&&!validMileage)){
          result.reason='Check next-service date or mileage against the completed visit'
        }else if(validMileage&&currentKm===null&&!validDate){
          result.reason='No mileage recorded since the oil service'
        }else{
          result.reminderState='Upcoming'
          result.reason='Next oil service not yet due on recorded information'
        }
      }
      output.push(result)
    }
  }
  return output
}
