import { useEffect, useState } from 'react'
import { supabase } from '../lib/supabase'

function formatTimelineDate(dateValue, dateOnly = false) {
  if (!dateValue) {
    return 'Date not recorded'
  }

  if (dateOnly) {
    return new Date(
      `${dateValue}T00:00:00`
    ).toLocaleDateString('en-IE', {
      day: '2-digit',
      month: 'long',
      year: 'numeric',
    })
  }

  return new Date(dateValue).toLocaleString('en-IE')
}

export default function VehicleTimeline({
  registration,
  refreshKey = 0,
}) {
  const [events, setEvents] = useState([])
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    async function loadTimeline() {
      setLoading(true)

      const [
        visitsResult,
        filesResult,
        auditResult,
      ] = await Promise.all([
        supabase
          .from('service_visits')
          .select(
            'id, service_date, mileage, completion_summary, created_at'
          )
          .eq('registration', registration),

        supabase
          .from('vehicle_files')
          .select(
            'id, category, description, created_at'
          )
          .eq('registration', registration),

        supabase
          .from('audit_log')
          .select(
            'id, action, table_name, changed_by_email, created_at'
          )
          .eq('registration', registration),
      ])

      const visitEvents = (
        visitsResult.data || []
      ).map((visit) => ({
        id: `visit-${visit.id}`,
        date: visit.service_date,
        dateOnly: true,
        title: 'Service Visit',
        detail:
          visit.completion_summary ||
          'Service visit recorded',
        mileage: visit.mileage,
      }))

      const fileEvents = (
        filesResult.data || []
      ).map((file) => ({
        id: `file-${file.id}`,
        date: file.created_at,
        dateOnly: false,
        title: file.category,
        detail:
          file.description ||
          'Document or photo uploaded',
      }))

      const auditEvents = (
        auditResult.data || []
      ).map((audit) => ({
        id: `audit-${audit.id}`,
        date: audit.created_at,
        dateOnly: false,
        title: `${audit.action} — ${audit.table_name}`,
        detail:
          audit.changed_by_email ||
          'System activity',
      }))

      setEvents(
        [
          ...visitEvents,
          ...fileEvents,
          ...auditEvents,
        ].sort((first, second) => {
          const firstDate = first.dateOnly
            ? new Date(`${first.date}T00:00:00`)
            : new Date(first.date)

          const secondDate = second.dateOnly
            ? new Date(`${second.date}T00:00:00`)
            : new Date(second.date)

          return secondDate - firstDate
        })
      )

      setLoading(false)
    }

    loadTimeline()
  }, [registration, refreshKey])

  return (
    <div style={{ marginTop: '30px' }}>
      <h2>Vehicle Timeline</h2>

      {loading && <p>Loading timeline...</p>}

      {!loading && events.length === 0 && (
        <p>No timeline events recorded yet.</p>
      )}

      {!loading &&
        events.map((event) => (
          <div
            key={event.id}
            style={{
              borderLeft: '4px solid #444',
              paddingLeft: '15px',
              marginBottom: '20px',
            }}
          >
            <strong>{event.title}</strong>

            <p style={{ margin: '5px 0' }}>
              {formatTimelineDate(
                event.date,
                event.dateOnly
              )}
            </p>

            <p>{event.detail}</p>

            {event.mileage != null && (
              <p>Mileage: {event.mileage}</p>
            )}
          </div>
        ))}
    </div>
  )
}
