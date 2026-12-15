import { buildReminderRecords } from './serviceReminderStatus'
import { validateInspection } from './vehicleInspection'

// Add future reminder types here and supply a record provider below.
export const REMINDER_TYPES = [
  { id: 'Oil Change', label: 'Oil Change', mode: 'service' },
  { id: 'NCT', label: 'NCT', mode: 'vehicle-expiry', typeField: 'inspection_type', dateField: 'inspection_expiry_date' },
  { id: 'CVRT', label: 'CVRT', mode: 'vehicle-expiry', typeField: 'inspection_type', dateField: 'inspection_expiry_date' },
]

export function contactMethods(vehicle) {
  const email = String(vehicle?.email ?? '').trim()
  const phone = String(vehicle?.phone ?? '').trim()
  const digits = phone.replace(/\D/g, '')
  return {
    email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : '',
    phone: /^[+\d\s().-]+$/.test(phone) && digits.length >= 7 && digits.length <= 15 && !/^(\d)\1+$/.test(digits) ? phone : '',
  }
}

export function localReminderDate() {
  const parts = new Intl.DateTimeFormat('en-IE', {
    timeZone: 'Europe/Dublin', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date())
  const get = type => parts.find(part => part.type === type).value
  return [get('year'), get('month'), get('day')].join('-')
}

function dayNumber(date) {
  return Date.parse(date + 'T00:00:00Z') / 86400000
}

export function buildCentreRecords(vehicles, reminders, visits, today = localReminderDate()) {
  const contactable = new Map()
  for (const vehicle of vehicles) {
    const contacts = contactMethods(vehicle)
    if (contacts.phone || contacts.email) contactable.set(vehicle.registration, { vehicle, contacts })
  }

  const records = buildReminderRecords(
    reminders.filter(r => ['service', 'oil change', 'oil service'].includes(String(r.reminder_type || 'Service').trim().toLowerCase())),
    visits,
    today,
  ).filter(r => contactable.has(r.registration)).map(r => ({
    ...r, recordKey: 'service:' + r.id, kind: 'Oil Change', source: 'service',
    ...contactable.get(r.registration),
  }))

  // Expiry reminders are derived directly from the vehicle, not duplicated in
  // service_reminders. Updating the recorded expiry immediately renews the reminder.
  for (const [registration, owner] of contactable) {
    for (const type of REMINDER_TYPES.filter(t => t.mode === 'vehicle-expiry')) {
      const vehicle = owner.vehicle
      const dueDate = vehicle[type.dateField]
      if (vehicle[type.typeField] !== type.id || !dueDate) continue
      const invalid = validateInspection(type.id, dueDate)
      const days = invalid ? null : dayNumber(dueDate) - dayNumber(today)
      const state = invalid ? 'Review' : days < 0 ? 'Overdue' : days === 0 ? 'Due' : 'Upcoming'
      records.push({
        id: 'expiry:' + type.id + ':' + registration,
        recordKey: 'expiry:' + type.id + ':' + registration,
        registration, kind: type.id, source: type.mode,
        due_date: dueDate, due_mileage: null, due_mileage_unit: null,
        daysRemaining: days, kmRemaining: null,
        status: 'Open', reminderState: state,
        overdue: state === 'Overdue', dueNow: state === 'Due' || state === 'Overdue',
        reason: invalid || (state === 'Overdue' ? type.label + ' expiry passed' : state === 'Due' ? type.label + ' expires today' : type.label + ' expiry approaching'),
        ...owner,
      })
    }
  }
  return records
}

export function withinThirtyDays(record) {
  return record.reminderState === 'Upcoming' && record.daysRemaining !== null && record.daysRemaining >= 1 && record.daysRemaining <= 30
}

export function countCentreRecords(records) {
  return records.reduce((counts, r) => {
    if (r.dueNow) counts.due += 1
    if (r.overdue) counts.overdue += 1
    if (r.reminderState === 'Due') counts.today += 1
    if (withinThirtyDays(r)) counts.nextThirtyDays += 1
    if (r.reminderState === 'Upcoming') counts.upcoming += 1
    if (r.reminderState === 'Review') counts.review += 1
    if (['Completed', 'Superseded'].includes(r.reminderState)) counts.completed += 1
    return counts
  }, { due: 0, overdue: 0, today: 0, nextThirtyDays: 0, upcoming: 0, review: 0, completed: 0 })
}

export function filterCentreRecords(records, { kind = 'All', status = 'Due', search = '' } = {}) {
  const query = search.trim().toLowerCase()
  const priority = { Overdue: 0, Due: 1, Upcoming: 2, Review: 3, Completed: 4, Superseded: 5 }
  return records.filter(r => {
    if (kind !== 'All' && r.kind !== kind) return false
    if (status === 'Due' && !r.dueNow) return false
    if (status === '30' && !withinThirtyDays(r)) return false
    if (status === 'History' && !['Completed', 'Superseded'].includes(r.reminderState)) return false
    if (!['All', 'Due', '30', 'History'].includes(status) && r.reminderState !== status) return false
    return !query || [r.registration, r.kind, r.notes, r.vehicle?.customer_name, r.contacts.phone, r.contacts.email, r.vehicle?.make, r.vehicle?.model].filter(Boolean).join(' ').toLowerCase().includes(query)
  }).sort((a, b) => (priority[a.reminderState] ?? 9) - (priority[b.reminderState] ?? 9)
    || (a.daysRemaining ?? Infinity) - (b.daysRemaining ?? Infinity)
    || (a.kmRemaining ?? Infinity) - (b.kmRemaining ?? Infinity)
    || a.registration.localeCompare(b.registration) || a.kind.localeCompare(b.kind))
}

export function countdownLabel(record) {
  if (['Completed', 'Superseded', 'Review'].includes(record.reminderState)) return ''
  const days = record.daysRemaining
  if (days === null || days === undefined) return ''
  if (days < 0) return Math.abs(days) + (days === -1 ? ' day' : ' days') + ' past due date'
  if (days === 0) return 'Due today'
  return days + (days === 1 ? ' day' : ' days') + ' remaining'
}
