import {
  useCallback,
  useEffect,
  useMemo,
  useState,
} from 'react'
import { supabase } from '../lib/supabase'
import { syncVisitFromReminder } from '../lib/serviceReminderSync'
import { REMINDER_TYPES, buildCentreRecords, countCentreRecords, filterCentreRecords, countdownLabel, withinThirtyDays, localReminderDate } from '../lib/reminderCentre'
import { validateInspection } from '../lib/vehicleInspection'
import ConfirmDialog from '../components/ConfirmDialog'
import StatusMessage from '../components/StatusMessage'
import VehicleProfile from './VehicleProfile'

function formatDate(value) {
  if (!value) {
    return 'Not set'
  }

  return new Date(
    `${value}T00:00:00`
  ).toLocaleDateString('en-IE', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  })
}

function formatMileage(value, unit) {
  if (
    value === null ||
    value === undefined ||
    value === ''
  ) {
    return 'Not set'
  }

  return `${Number(value).toLocaleString(
    'en-IE'
  )} ${unit || 'KM'}`
}

export default function ServiceReminders({
  backToDashboard,
  openVehicleSearch,
}) {
  const [reminders, setReminders] = useState([])
  const [vehicles, setVehicles] = useState([])
  const [visits, setVisits] = useState([])
  const [searchText, setSearchText] = useState('')
  const [statusFilter, setStatusFilter] =
    useState('Due')
  const [kindFilter, setKindFilter] = useState('All')
  const [today, setToday] = useState(localReminderDate)

  const [editingReminder, setEditingReminder] =
    useState(null)
  const [selectedVehicle, setSelectedVehicle] = useState(null)
  const [openingRegistration, setOpeningRegistration] = useState(null)

  const [editDueDate, setEditDueDate] =
    useState('')

  const [editDueMileage, setEditDueMileage] =
    useState('')

  const [editMileageUnit, setEditMileageUnit] =
    useState('KM')

  const [editNotes, setEditNotes] =
    useState('')

  const [savingReminder, setSavingReminder] =
    useState(false)

  const [processingReminderId, setProcessingReminderId] =
    useState(null)
  const [pendingDeleteReminder, setPendingDeleteReminder] =
    useState(null)

  const [loading, setLoading] = useState(true)
  const [errorMessage, setErrorMessage] =
    useState('')

  const [successMessage, setSuccessMessage] =
    useState('')

  const loadReminders = useCallback(async () => {
    setLoading(true)
    setErrorMessage('')

    const [remindersResult, vehiclesResult, visitsResult] =
      await Promise.all([
        supabase
          .from('service_reminders')
          .select('*')
          .order('due_date', {
            ascending: true,
            nullsFirst: false,
          })
          .order('id', {
            ascending: false,
          }),

        supabase
          .from('vehicles')
          .select(
            `
              registration,
              customer_name,
              email,
              phone,
              make,
              model,
              year,
              inspection_type,
              inspection_expiry_date
            `
          )
          .order('registration', {
            ascending: true,
          }),

        supabase
          .from('service_visits')
          .select('id, registration, service_date, job_status, mileage, mileage_unit, repairs_report, completion_summary, repair_parts, next_service_due_date, next_service_due_mileage')
          .order('service_date', { ascending: false })
          .order('id', { ascending: false }),
      ])

    if (remindersResult.error) {
      setErrorMessage(
        `Unable to load reminders: ${remindersResult.error.message}`
      )
      setLoading(false)
      return
    }

    if (vehiclesResult.error) {
      setErrorMessage(
        `Unable to load vehicle details: ${vehiclesResult.error.message}`
      )
      setLoading(false)
      return
    }

    if (visitsResult.error) {
      setErrorMessage(`Unable to verify service history: ${visitsResult.error.message}`)
      setReminders([])
      setVisits([])
      setLoading(false)
      return
    }

    setVisits(visitsResult.data || [])
    setReminders(remindersResult.data || [])
    setVehicles(vehiclesResult.data || [])
    setLoading(false)
  }, [])

  useEffect(() => {
    loadReminders()
  }, [loadReminders])

  useEffect(() => {
    const refreshDate = () => setToday(localReminderDate())
    const timer = window.setInterval(refreshDate, 60000)
    window.addEventListener('focus', refreshDate)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', refreshDate)
    }
  }, [])

  useEffect(() => {
    if (selectedVehicle) {
      window.scrollTo(0, 0)
    } else if (editingReminder) {
      document.getElementById('reminder-edit-panel')?.scrollIntoView({
        block: 'start',
        behavior: 'smooth',
      })
    }
  }, [selectedVehicle?.registration, editingReminder])

  const reminderRecords = useMemo(
    () => buildCentreRecords(vehicles, reminders, visits, today),
    [reminders, vehicles, visits, today]
  )

  const reminderCounts = useMemo(
    () => countCentreRecords(reminderRecords.filter(r => kindFilter === 'All' || r.kind === kindFilter)),
    [reminderRecords, kindFilter]
  )

  const filteredReminders = useMemo(
    () => filterCentreRecords(reminderRecords, { kind: kindFilter, status: statusFilter, search: searchText }),
    [reminderRecords, kindFilter, statusFilter, searchText]
  )

  function clearMessages() {
    setErrorMessage('')
    setSuccessMessage('')
  }

  async function openVehicleEditor(reminder) {
    if (openingRegistration || savingReminder || processingReminderId) return
    clearMessages()
    setOpeningRegistration(reminder.registration)
    try {
      const { data, error } = await supabase
        .from('vehicles')
        .select('*')
        .eq('registration', reminder.registration)
        .maybeSingle()
      if (error || !data) {
        setErrorMessage(error
          ? `Unable to open vehicle: ${error.message}`
          : `Vehicle ${reminder.registration} was not found in the archive.`)
        window.scrollTo(0, 0)
        return
      }
      setSelectedVehicle(data)
    } catch (error) {
      setErrorMessage(`Unable to open vehicle: ${error.message || 'Please try again.'}`)
      window.scrollTo(0, 0)
    } finally {
      setOpeningRegistration(null)
    }
  }

  async function backToReminders() {
    setSelectedVehicle(null)
    window.scrollTo(0, 0)
    await loadReminders()
  }

  function openEditor(reminder) {
    clearMessages()

    setEditingReminder(reminder)

    setEditDueDate(
      reminder.due_date || ''
    )

    setEditDueMileage(
      reminder.due_mileage ??
        ''
    )

    setEditMileageUnit(
      reminder.due_mileage_unit || 'KM'
    )

    setEditNotes(
      reminder.notes || ''
    )
  }

  function closeEditor() {
    if (savingReminder) {
      return
    }

    setEditingReminder(null)
    setEditDueDate('')
    setEditDueMileage('')
    setEditMileageUnit('KM')
    setEditNotes('')
  }

  async function saveReminder(event) {
    event.preventDefault()

    if (!editingReminder) {
      return
    }

    clearMessages()

    if (editingReminder.source === 'vehicle-expiry') {
      const validation = validateInspection(editingReminder.kind, editDueDate)
      if (!editDueDate || validation) {
        setErrorMessage(validation || 'Enter the actual new expiry date from the vehicle’s test certificate.')
        return
      }
      setSavingReminder(true)
      try {
        const { error } = await supabase.from('vehicles')
          .update({ inspection_expiry_date: editDueDate })
          .eq('registration', editingReminder.registration)
          .eq('inspection_type', editingReminder.kind)
          .eq('inspection_expiry_date', editingReminder.due_date)
          .select('registration').single()
        if (error) throw error
      } catch (error) {
        setErrorMessage('Unable to update expiry: ' + (error.message || 'The vehicle record may have changed; reload and try again.'))
        return
      } finally {
        setSavingReminder(false)
      }
      setEditingReminder(null)
      setSuccessMessage(`${editingReminder.kind} expiry updated for ${editingReminder.registration}.`)
      await loadReminders()
      return
    }

    if (!editDueDate && (editDueMileage === '' || editDueMileage == null)) {
      setErrorMessage(
        'Enter a due date, due mileage or both.'
      )
      return
    }

    if (editDueMileage !== '' && editDueMileage != null && (!Number.isFinite(Number(editDueMileage)) || Number(editDueMileage) < 0)) {
      setErrorMessage('Enter a valid non-negative due mileage.')
      return
    }

    setSavingReminder(true)

    try {
      await syncVisitFromReminder(supabase, editingReminder, {
        due_date: editDueDate || null,
        due_mileage: editDueMileage !== '' && editDueMileage != null ? Number(editDueMileage) : null,
        due_mileage_unit: editMileageUnit,
        notes: editNotes.trim() || null,
      })
    } catch (error) {
      setErrorMessage(error.message || 'Unable to synchronise the service reminder.')
      return
    } finally {
      setSavingReminder(false)
    }

    setEditingReminder(null)

    setSuccessMessage(
      `Reminder and linked service visit for ${editingReminder.registration} were updated.`
    )

    await loadReminders()
  }

  async function completeReminder(reminder) {
    if (reminder.source !== 'service') return
    clearMessages()
    setProcessingReminderId(reminder.id)

    const { error } = await supabase
      .from('service_reminders')
      .update({
        status: 'Completed',
        completed_at: new Date().toISOString(),
      })
      .eq('id', reminder.id)

    setProcessingReminderId(null)

    if (error) {
      setErrorMessage(
        `Unable to complete reminder: ${error.message}`
      )
      return
    }

    setSuccessMessage(
      `${reminder.registration} reminder was completed.`
    )

    await loadReminders()
  }

  async function reopenReminder(reminder) {
    if (reminder.source !== 'service') return
    clearMessages()
    setProcessingReminderId(reminder.id)

    const { error } = await supabase
      .from('service_reminders')
      .update({
        status: 'Open',
        completed_at: null,
      })
      .eq('id', reminder.id)

    setProcessingReminderId(null)

    if (error) {
      setErrorMessage(
        `Unable to reopen reminder: ${error.message}`
      )
      return
    }

    setSuccessMessage(
      `${reminder.registration} reminder was reopened.`
    )

    await loadReminders()
  }

  function deleteReminder(reminder) {
    if (reminder.source !== 'service') return
    clearMessages()
    setPendingDeleteReminder(reminder)
  }

  async function confirmDeleteReminder() {
    const reminder = pendingDeleteReminder

    if (!reminder || reminder.source !== 'service' || processingReminderId) {
      return
    }

    setProcessingReminderId(reminder.id)

    const { error } = await supabase
      .from('service_reminders')
      .delete()
      .eq('id', reminder.id)

    setProcessingReminderId(null)

    if (error) {
      setErrorMessage(
        `Unable to delete reminder: ${error.message}`
      )
      return
    }

    setPendingDeleteReminder(null)
    setSuccessMessage(
      `${reminder.registration} reminder was deleted.`
    )

    await loadReminders()
  }

  async function handleLogout() {
    const { error } =
      await supabase.auth.signOut()

    if (error) {
      setErrorMessage(
        `Unable to log out: ${error.message}`
      )
    }
  }

  if (selectedVehicle) {
    return (
      <div className="app vehicle-search-page">
        <header className="app-header">
          <div className="app-header-inner">
            <button type="button" onClick={backToReminders}>
              Back to Service Reminders
            </button>
            <h1 className="app-header-title">Vehicle Service Archive</h1>
            <div className="app-header-actions">
              <button type="button" onClick={handleLogout}>Logout</button>
            </div>
          </div>
        </header>
        <div className="vehicle-search-container">
          <StatusMessage
            type="error"
            title="Action not completed"
            message={errorMessage}
            onClose={() => setErrorMessage('')}
          />
          <VehicleProfile
            key={selectedVehicle.registration}
            vehicle={selectedVehicle}
            initiallyEditing
            onVehicleUpdated={setSelectedVehicle}
          />
        </div>
      </div>
    )
  }

  return (
    <div className="service-reminders-page">
      <header className="service-reminders-header">
        <div className="service-reminders-header-inner">
          <button
            type="button"
            onClick={backToDashboard}
          >
            Back to Dashboard
          </button>

          <div>
            <span>
              DZ Services Workshop Management
            </span>

            <h1>Reminder Centre</h1>
          </div>

          <button
            type="button"
            onClick={handleLogout}
          >
            Logout
          </button>
        </div>
      </header>

      <main className="service-reminders-container">
        <section className="service-reminders-heading">
          <div>
            <span className="service-reminders-eyebrow">
              Workshop Follow-up
            </span>

            <h2>Manage Vehicle Reminders</h2>

            <p>
              Oil changes and vehicle test expiries in one place. Only vehicles with a usable phone number or email appear; a customer name is not required.
            </p>
          </div>

          <button
            type="button"
            className="service-reminders-primary-button"
            onClick={openVehicleSearch}
          >
            Open Vehicle Search
          </button>
        </section>

        <StatusMessage
          type="error"
          title="Action not completed"
          message={errorMessage}
          onClose={() => setErrorMessage('')}
        />

        <StatusMessage
          type="success"
          title="Action completed"
          message={successMessage}
          onClose={() => setSuccessMessage('')}
        />

        {editingReminder && (
          <section id="reminder-edit-panel" className="service-reminder-edit-panel">
            <div className="service-reminder-edit-heading">
              <div>
                <span className="service-reminders-eyebrow">
                  Edit {editingReminder.kind} Reminder
                </span>

                <h2>
                  {editingReminder.registration}
                </h2>
              </div>

              <button
                type="button"
                onClick={closeEditor}
                disabled={savingReminder}
              >
                Close
              </button>
            </div>

            <form
              className="service-reminder-edit-form"
              onSubmit={saveReminder}
            >
              <div>
                <label htmlFor="reminder-due-date">
                  {editingReminder.source === 'vehicle-expiry' ? 'Actual expiry date' : 'Due Date'}
                </label>

                <input
                  id="reminder-due-date"
                  type="date"
                  value={editDueDate}
                  onChange={(event) =>
                    setEditDueDate(
                      event.target.value
                    )
                  }
                  disabled={savingReminder}
                />
              </div>

              {editingReminder.source === 'service' && (
                <>
              <div>
                <label htmlFor="reminder-mileage">
                  Due Mileage
                </label>

                <input
                  id="reminder-mileage"
                  type="number"
                  min="0"
                  value={editDueMileage}
                  onChange={(event) =>
                    setEditDueMileage(
                      event.target.value
                    )
                  }
                  disabled={savingReminder}
                />
              </div>

              <div>
                <label htmlFor="reminder-unit">
                  Mileage Unit
                </label>

                <select
                  id="reminder-unit"
                  value={editMileageUnit}
                  onChange={(event) =>
                    setEditMileageUnit(
                      event.target.value
                    )
                  }
                  disabled={savingReminder}
                >
                  <option value="KM">KM</option>
                  <option value="Miles">
                    Miles
                  </option>
                </select>
              </div>

              <div className="service-reminder-edit-notes">
                <label htmlFor="reminder-notes">
                  Notes
                </label>

                <textarea
                  id="reminder-notes"
                  value={editNotes}
                  onChange={(event) =>
                    setEditNotes(
                      event.target.value
                    )
                  }
                  disabled={savingReminder}
                />
              </div>

                </>
              )}

              {editingReminder.source === 'vehicle-expiry' && (
                <p className="service-reminder-edit-notes">
                  Enter the expiry date shown on the actual test certificate. Saving updates the vehicle record and its reminder together.
                </p>
              )}

              <div className="service-reminder-edit-actions">
                <button
                  type="button"
                  className="secondary-button"
                  onClick={closeEditor}
                  disabled={savingReminder}
                >
                  Cancel
                </button>

                <button
                  type="submit"
                  className="service-reminders-primary-button"
                  disabled={savingReminder}
                >
                  {savingReminder
                    ? 'Saving Reminder...'
                    : 'Save Reminder'}
                </button>
              </div>
            </form>
          </section>
        )}

        <section className="service-reminder-stats reminder-centre-stats" aria-label="Reminder overview">
          {[
            { status: 'Due', label: 'Due / Overdue', count: reminderCounts.due, detail: reminderCounts.overdue + ' overdue · ' + reminderCounts.today + ' due now', tone: 'urgent' },
            { status: '30', label: 'Due within 30 days', count: reminderCounts.nextThirtyDays, detail: 'Plan bookings in advance', tone: 'soon' },
            { status: 'Upcoming', label: 'Upcoming', count: reminderCounts.upcoming, detail: 'All future reminders', tone: 'future' },
            { status: 'Review', label: 'Needs Review', count: reminderCounts.review, detail: 'Check recorded details', tone: 'review' },
          ].map(item => (
            <button type="button" key={item.status}
              className={'reminder-centre-stat ' + item.tone + (statusFilter === item.status ? ' selected' : '')}
              aria-pressed={statusFilter === item.status}
              onClick={() => setStatusFilter(item.status)}>
              <span>{item.label}</span>
              <strong>{loading ? '—' : item.count}</strong>
              <small>{item.detail}</small>
            </button>
          ))}
        </section>

        <section className="service-reminders-panel reminder-centre-panel">
          <div className="reminder-centre-type-filter" aria-label="Reminder type">
            <span>Reminder type</span>
            <div className="reminder-centre-type-buttons">
              {[{ id: 'All', label: 'All types' }, ...REMINDER_TYPES].map(type => (
                <button type="button" key={type.id}
                  className={kindFilter === type.id ? 'selected' : ''}
                  aria-pressed={kindFilter === type.id}
                  onClick={() => setKindFilter(type.id)}>{type.label}</button>
              ))}
            </div>
          </div>
          <div className="service-reminders-tools">
            <div>
              <label htmlFor="reminder-search">
                Search Reminders
              </label>

              <input
                id="reminder-search"
                type="text"
                placeholder="Registration, customer, phone or email"
                value={searchText}
                onChange={(event) =>
                  setSearchText(event.target.value)
                }
              />
            </div>

            <div>
              <label htmlFor="reminder-status">
                Status
              </label>

              <select
                id="reminder-status"
                value={statusFilter}
                onChange={(event) =>
                  setStatusFilter(
                    event.target.value
                  )
                }
              >
                <option value="Due">Due / Overdue</option>
                <option value="30">Due within 30 days</option>
                <option value="Upcoming">Upcoming (all future)</option>
                <option value="Review">Needs Review ({reminderCounts.review})</option>
                <option value="History">Completed / Superseded</option>
                <option value="All">All contactable records</option>
              </select>
            </div>
          </div>

          {!loading && (
            <div className="reminder-centre-results">
              <strong>{filteredReminders.length} {filteredReminders.length === 1 ? 'reminder' : 'reminders'}</strong>
              <span>Counts are reminders, not unique vehicles.</span>
            </div>
          )}

          {loading && (
            <div className="service-reminders-empty">
              Loading reminders...
            </div>
          )}

          {!loading &&
            filteredReminders.length === 0 && (
              <div className="service-reminders-empty">
                {statusFilter === 'Due' && !searchText.trim() ? 'No due or overdue reminders for contactable vehicles in this category.' : statusFilter === '30' && !searchText.trim() ? 'No reminders due in the next 30 days for contactable vehicles in this category.' : 'No matching reminders.'}
              </div>
            )}

          {!loading &&
            filteredReminders.length > 0 && (
              <div className="service-reminder-list">
                {filteredReminders.map(
                  (reminder) => (
                    <article
                      key={reminder.recordKey}
                      className={
                        reminder.overdue
                          ? 'service-reminder-card overdue'
                          : 'service-reminder-card'
                      }
                    >
                      <div className="service-reminder-card-top">
                        <div>
                          <span>Registration</span>

                          <strong>
                            {reminder.registration}
                          </strong>
                        </div>

                        <div className="reminder-centre-card-tags">
                        <span className={'reminder-centre-kind ' + (reminder.kind === 'Oil Change' ? 'oil' : reminder.kind.toLowerCase())}>{reminder.kind}</span>
                        <span
                          className={
                            ['Completed', 'Superseded'].includes(reminder.reminderState)
                              ? 'service-reminder-status completed'
                              : reminder.overdue
                                ? 'service-reminder-status overdue'
                                : 'service-reminder-status open'
                          }
                        >
                          {reminder.reminderState === 'Review' ? 'Needs Review' : withinThirtyDays(reminder) ? 'Due within 30 days' : reminder.reminderState}
                        </span>
                        </div>
                      </div>

                      {countdownLabel(reminder) && (
                        <div className={'reminder-centre-countdown ' + (reminder.overdue ? 'urgent' : withinThirtyDays(reminder) || reminder.dueNow ? 'soon' : '')}>
                          <strong>{countdownLabel(reminder)}</strong>
                          <span>{reminder.source === 'vehicle-expiry' ? 'Test certificate expiry' : 'Scheduled service date'}</span>
                        </div>
                      )}

                      <div className="service-reminder-details">
                        <div>
                          <span>Customer</span>

                          <strong>
                            {reminder.vehicle
                              ?.customer_name ||
                              'Not recorded'}
                          </strong>
                        </div>

                        <div>
                          <span>Vehicle</span>

                          <strong>
                            {[
                              reminder.vehicle?.year,
                              reminder.vehicle?.make,
                              reminder.vehicle?.model,
                            ]
                              .filter(Boolean)
                              .join(' ') ||
                              'Not recorded'}
                          </strong>
                        </div>

                        <div>
                          <span>{reminder.source === 'vehicle-expiry' ? 'Expiry date' : 'Due date'}</span>

                          <strong>
                            {formatDate(
                              reminder.due_date
                            )}
                          </strong>
                        </div>

                        {reminder.source === 'service' && <div>
                          <span>Due Mileage</span>

                          <strong>
                            {formatMileage(
                              reminder.due_mileage,
                              reminder.due_mileage_unit
                            )}
                          </strong>
                        </div>}

                        <div>
                          <span>Timing</span>

                          <strong>
                            {reminder.reason}
                          </strong>
                        </div>
                      </div>

                      <div className="reminder-centre-contacts">
                        {reminder.contacts.phone && <span><b>Phone</b> <a href={'tel:' + reminder.contacts.phone.replace(/[^+\d]/g, '')}>{reminder.contacts.phone}</a></span>}
                        {reminder.contacts.email && <span><b>Email</b> <a href={'mailto:' + reminder.contacts.email}>{reminder.contacts.email}</a></span>}
                      </div>

                      {reminder.kmRemaining !== null && (
                        <p className="service-reminder-notes">
                          {reminder.kmRemaining < 0
                            ? `${Math.round(Math.abs(reminder.kmRemaining)).toLocaleString('en-IE')} km past recorded target`
                            : `${Math.round(reminder.kmRemaining).toLocaleString('en-IE')} km remaining from latest recorded mileage`}
                        </p>
                      )}

                      {reminder.notes && (
                        <p className="service-reminder-notes">
                          {reminder.notes}
                        </p>
                      )}

                      <footer className="service-reminder-actions">
                        <button
                          type="button"
                          onClick={() => openVehicleEditor(reminder)}
                          disabled={Boolean(openingRegistration || savingReminder || processingReminderId)}
                        >
                          {openingRegistration === reminder.registration ? 'Opening...' : 'Edit Vehicle'}
                        </button>

                        <button
                          type="button"
                          onClick={() => openEditor(reminder)}
                          disabled={Boolean(openingRegistration || savingReminder || processingReminderId)}
                        >
                          {reminder.source === 'vehicle-expiry' ? 'Update Expiry' : 'Edit Reminder'}
                        </button>

                        {reminder.source === 'service' && <>
                        {reminder.status ===
                        'Open' ? (
                          <button
                            type="button"
                            className="service-reminder-complete-button"
                            onClick={() =>
                              completeReminder(
                                reminder
                              )
                            }
                            disabled={
                              processingReminderId ===
                              reminder.id
                            }
                          >
                            {processingReminderId ===
                            reminder.id
                              ? 'Saving...'
                              : 'Mark Complete'}
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() =>
                              reopenReminder(
                                reminder
                              )
                            }
                            disabled={
                              processingReminderId ===
                              reminder.id
                            }
                          >
                            {processingReminderId ===
                            reminder.id
                              ? 'Saving...'
                              : 'Reopen'}
                          </button>
                        )}

                        <button
                          type="button"
                          className="danger-outline-button"
                          onClick={() =>
                            deleteReminder(reminder)
                          }
                          disabled={
                            processingReminderId ===
                            reminder.id
                          }
                        >
                          Delete
                        </button>
                        </>}
                      </footer>
                    </article>
                  )
                )}
              </div>
            )}
        </section>
      <ConfirmDialog
        open={Boolean(pendingDeleteReminder)}
        title="Delete service reminder"
        message={
          pendingDeleteReminder
            ? `Delete the service reminder for ${pendingDeleteReminder.registration}? This action cannot be undone.`
            : ''
        }
        confirmLabel="Delete Reminder"
        danger
        busy={Boolean(processingReminderId)}
        onCancel={() => {
          if (!processingReminderId) {
            setPendingDeleteReminder(null)
          }
        }}
        onConfirm={confirmDeleteReminder}
      />

      </main>
    </div>
  )
}