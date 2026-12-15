export function validateInspection(type, expiry) {
  if (type && !['NCT', 'CVRT'].includes(type)) return 'Select NCT or CVRT.'
  if (expiry && !type) return 'Select NCT or CVRT for the expiry date.'
  if (expiry) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(expiry)) return 'Enter a valid expiry date.'
    const parsed = new Date(expiry + 'T00:00:00Z')
    if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== expiry) return 'Enter a valid expiry date.'
  }
  return ''
}

export function inspectionLabel(vehicle) {
  return ['NCT', 'CVRT'].includes(vehicle?.inspection_type) ? vehicle.inspection_type + ' expiry date' : 'NCT / CVRT expiry date'
}

export function inspectionDate(vehicle) {
  const expiry = vehicle?.inspection_expiry_date
  if (!expiry || validateInspection(vehicle?.inspection_type, expiry)) return 'Not recorded'
  return new Intl.DateTimeFormat('en-IE', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(new Date(expiry + 'T00:00:00Z'))
}
