function scheduleFromVisit(visit) {
  return {
    due_date: visit.next_service_due_date || null,
    due_mileage: visit.next_service_due_mileage === '' || visit.next_service_due_mileage == null ? null : Number(visit.next_service_due_mileage),
    due_mileage_unit: visit.next_service_due_mileage_unit || 'KM',
  }
}

function scheduleFromReminder(reminder) {
  return {
    next_service_due_date: reminder.due_date || null,
    next_service_due_mileage: reminder.due_mileage === '' || reminder.due_mileage == null ? null : Number(reminder.due_mileage),
    next_service_due_mileage_unit: reminder.due_mileage_unit || 'KM',
  }
}

function sameSchedule(a,b) {
  return a.due_date === b.due_date && a.due_mileage === b.due_mileage && a.due_mileage_unit === b.due_mileage_unit
}

function newestReminder(rows) {
  return [...rows].sort((a,b)=>{
    const ta=Date.parse(a.created_at||''),tb=Date.parse(b.created_at||'')
    if(Number.isFinite(ta)&&Number.isFinite(tb)&&ta!==tb)return tb-ta
    return String(b.id).localeCompare(String(a.id),'en',{numeric:true})
  })[0] || null
}

async function linkedReminder(client,visit) {
  const {data,error}=await client.from('service_reminders').select('*')
    .eq('source_service_visit_id',visit.id).eq('registration',visit.registration)
  if(error)throw new Error(`Could not check linked reminders: ${error.message}`)
  return newestReminder(data||[])
}

export async function syncReminderFromVisit(client,visit) {
  const schedule=scheduleFromVisit(visit)
  const reminder=await linkedReminder(client,visit)
  if(reminder) {
    if(sameSchedule(schedule,scheduleFromVisit(scheduleFromReminder(reminder))))return
    const {error}=await client.from('service_reminders').update(schedule)
      .eq('id',reminder.id).eq('source_service_visit_id',visit.id).eq('registration',visit.registration)
      .select('id').single()
    if(error)throw new Error(`Could not update linked reminder: ${error.message}`)
    return
  }
  if(!schedule.due_date&&schedule.due_mileage===null)return
  const {error}=await client.from('service_reminders').insert({
    ...schedule,registration:visit.registration,source_service_visit_id:visit.id,
    reminder_type:'Service',notes:visit.completion_summary||null,status:'Open',
  }).select('id').single()
  if(error)throw new Error(`Could not create linked reminder: ${error.message}`)
}

export async function syncVisitFromReminder(client,reminder,changes) {
  if(reminder.source_service_visit_id==null)throw new Error('This reminder has no verified source service visit. Correct the original service visit from the vehicle history instead.')
  const {data:visit,error:readError}=await client.from('service_visits').select('*')
    .eq('id',reminder.source_service_visit_id).eq('registration',reminder.registration).maybeSingle()
  if(readError)throw new Error(`Could not verify original service visit: ${readError.message}`)
  if(!visit)throw new Error('The original service visit could not be verified. Correct the vehicle service history instead.')
  const latest=await linkedReminder(client,visit)
  if(!latest||String(latest.id)!==String(reminder.id))throw new Error('This reminder is not the latest linked reminder for its service visit. Edit the latest reminder or the original service visit instead.')
  const next= scheduleFromReminder(changes)
  if(!sameSchedule(scheduleFromVisit(visit),scheduleFromVisit(next))) {
    const {error}=await client.from('service_visits').update(next)
      .eq('id',visit.id).eq('registration',visit.registration).select('id').single()
    if(error)throw new Error(`Could not update original service visit: ${error.message}`)
  }
  const {error}=await client.from('service_reminders').update(changes)
    .eq('id',reminder.id).eq('source_service_visit_id',visit.id).eq('registration',visit.registration)
    .select('id').single()
  if(error)throw new Error(`Service visit schedule saved, but reminder update failed: ${error.message}. Retry saving this reminder to finish synchronisation.`)
}
