import {
  useCallback,
  useEffect,
  useMemo,
  useState,
} from 'react'
import { supabase } from '../lib/supabase'
import { buildReminderRecords } from '../lib/serviceReminderStatus'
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

function eligibleForUpcomingReminder(vehicle) {
  const name = String(vehicle?.customer_name ?? '').trim()
  const nameKey = name.toLowerCase().replace(/[\s._/-]+/g, '')
  const email = String(vehicle?.email ?? '').trim()
  const phone = String(vehicle?.phone ?? '').trim()
  const phoneDigits = phone.replace(/\D/g, '')
  const placeholderNames = new Set([
    'unknown', 'unkown', 'unknow', 'notknown', 'na', 'none', 'null',
    'notprovided', 'notrecorded', 'notset', 'tbc', 'tbd', 'customer', 'unnamed',
  ])
  return (
    /\p{L}/u.test(name) &&
    !placeholderNames.has(nameKey) &&
    !/^(?:unknown|unkown|unknow)\b/i.test(name) &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) &&
    /^[+\d\s().-]+$/.test(phone) &&
    phoneDigits.length >= 7 &&
    phoneDigits.length <= 15 &&
    !/^(\d)\1+$/.test(phoneDigits)
  )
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
              year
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
    if (selectedVehicle) {
      window.scrollTo(0, 0)
    } else if (editingReminder) {
      document.getElementById('reminder-edit-panel')?.scrollIntoView({
        block: 'start',
        behavior: 'smooth',
      })
    }
  }, [selectedVehicle?.registration, editingReminder])

  const reminderRecords = useMemo(() => {
    const vehicleMap = new Map(vehicles.map(vehicle => [vehicle.registration, vehicle]))
    return buildReminderRecords(reminders, visits).map(reminder => ({
      ...reminder,
      vehicle: vehicleMap.get(reminder.registration) || null,
    }))
  }, [reminders, vehicles, visits])

  const filteredReminders = useMemo(() => {
    const search = searchText
      .trim()
      .toLowerCase()

    return reminderRecords.filter((reminder) => {
      if (statusFilter === 'Upcoming' && !eligibleForUpcomingReminder(reminder.vehicle)) return false
      if (statusFilter === 'Due' && !reminder.dueNow) return false
      if (statusFilter === 'History' && !['Completed', 'Superseded'].includes(reminder.reminderState)) return false
      if (!['All', 'Due', 'History'].includes(statusFilter) && reminder.reminderState !== statusFilter) return false

      if (!search) {
        return true
      }

      const searchableText = [
        reminder.registration,
        reminder.reminder_type,
        reminder.notes,
        reminder.vehicle?.customer_name,
        reminder.vehicle?.email,
        reminder.vehicle?.phone,
        reminder.vehicle?.make,
        reminder.vehicle?.model,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()

      return searchableText.includes(search)
    })
  }, [
    reminderRecords,
    searchText,
    statusFilter,
  ])

  const reminderCounts = useMemo(() => {
    return reminderRecords.reduce((counts, reminder) => {
      if (reminder.dueNow) counts.due += 1
      if (reminder.overdue) counts.overdue += 1
      if (reminder.reminderState === 'Upcoming' && eligibleForUpcomingReminder(reminder.vehicle) && reminder.daysRemaining !== null && reminder.daysRemaining <= 7) counts.nextSevenDays += 1
      if (reminder.reminderState === 'Review') counts.review += 1
      if (['Completed', 'Superseded'].includes(reminder.reminderState)) counts.completed += 1
      return counts
    }, { due: 0, overdue: 0, nextSevenDays: 0, completed: 0, review: 0 })
  }, [reminderRecords])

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

    if (!editDueDate && !editDueMileage) {
      setErrorMessage(
        'Enter a due date, due mileage or both.'
      )
      return
    }

    setSavingReminder(true)

    let duplicateQuery = supabase
      .from('service_reminders')
      .select('id')
      .eq('registration', editingReminder.registration)
      .eq('status', 'Open')
      .neq('id', editingReminder.id)

    duplicateQuery = editDueDate
      ? duplicateQuery.eq('due_date', editDueDate)
      : duplicateQuery.is('due_date', null)

    duplicateQuery = editDueMileage
      ? duplicateQuery.eq(
          'due_mileage',
          Number(editDueMileage)
        )
      : duplicateQuery.is('due_mileage', null)

    const {
      data: duplicateReminder,
      error: duplicateError,
    } = await duplicateQuery.limit(1).maybeSingle()

    if (duplicateError) {
      setSavingReminder(false)
      setErrorMessage(
        `Unable to check for duplicate reminders: ${duplicateError.message}`
      )
      return
    }

    if (duplicateReminder) {
      setSavingReminder(false)
      setErrorMessage(
        'An identical open reminder already exists for this vehicle.'
      )
      return
    }

    const { error } = await supabase
      .from('service_reminders')
      .update({
        due_date:
          editDueDate || null,

        due_mileage:
          editDueMileage
            ? Number(editDueMileage)
            : null,

        due_mileage_unit:
          editMileageUnit,

        notes:
          editNotes.trim() || null,
      })
      .eq('id', editingReminder.id)

    setSavingReminder(false)

    if (error) {
      setErrorMessage(
        `Unable to update reminder: ${error.message}`
      )
      return
    }

    setEditingReminder(null)

    setSuccessMessage(
      `Reminder for ${editingReminder.registration} was updated.`
    )

    await loadReminders()
  }

  async function completeReminder(reminder) {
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
    clearMessages()
    setPendingDeleteReminder(reminder)
  }

  async function confirmDeleteReminder() {
    const reminder = pendingDeleteReminder

    if (!reminder || processingReminderId) {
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

            <h1>Service Reminder Centre</h1>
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

            <h2>Service Reminders</h2>

            <p>
              Only oil services due by date or recorded mileage appear by default. Upcoming shows vehicles with a recorded customer name, valid phone number and email. Other records remain available in All Records.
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
                  Edit Reminder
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
                  Due Date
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

        <section className="service-reminder-stats">
          <article>
            <span>Due Now</span>
            <strong>
              {loading
                ? '—'
                : reminderCounts.due}
            </strong>
          </article>

          <article className="attention">
            <span>Overdue</span>
            <strong>
              {loading
                ? '—'
                : reminderCounts.overdue}
            </strong>
          </article>

          <article>
            <span>Next 7 Days (Contactable)</span>
            <strong>
              {loading
                ? '—'
                : reminderCounts.nextSevenDays}
            </strong>
          </article>

          <article>
            <span>History</span>
            <strong>
              {loading
                ? '—'
                : reminderCounts.completed}
            </strong>
          </article>
        </section>

        <section className="service-reminders-panel">
          <div className="service-reminders-tools">
            <div>
              <label htmlFor="reminder-search">
                Search Reminders
              </label>

              <input
                id="reminder-search"
                type="text"
                placeholder="Registration, customer, email or notes"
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
                <option value="Upcoming">Upcoming</option>
                <option value="Review">Needs Review ({reminderCounts.review})</option>
                <option value="History">Completed / Superseded</option>
                <option value="All">All Records</option>
              </select>
            </div>
          </div>

          {loading && (
            <div className="service-reminders-empty">
              Loading reminders...
            </div>
          )}

          {!loading &&
            filteredReminders.length === 0 && (
              <div className="service-reminders-empty">
                {statusFilter === 'Due' && !searchText.trim() ? 'No oil services currently due on recorded information.' : statusFilter === 'Upcoming' && !searchText.trim() ? 'No upcoming services with complete customer contact details.' : 'No reminders match the current search.'}
              </div>
            )}

          {!loading &&
            filteredReminders.length > 0 && (
              <div className="service-reminder-list">
                {filteredReminders.map(
                  (reminder) => (
                    <article
                      key={reminder.id}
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

                        <span
                          className={
                            ['Completed', 'Superseded'].includes(reminder.reminderState)
                              ? 'service-reminder-status completed'
                              : reminder.overdue
                                ? 'service-reminder-status overdue'
                                : 'service-reminder-status open'
                          }
                        >
                          {reminder.reminderState}
                        </span>
                      </div>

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
                          <span>Due Date</span>

                          <strong>
                            {formatDate(
                              reminder.due_date
                            )}
                          </strong>
                        </div>

                        <div>
                          <span>Due Mileage</span>

                          <strong>
                            {formatMileage(
                              reminder.due_mileage,
                              reminder.due_mileage_unit
                            )}
                          </strong>
                        </div>

                        <div>
                          <span>Timing</span>

                          <strong>
                            {reminder.reason}
                          </strong>
                        </div>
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
                          Edit Reminder
                        </button>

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