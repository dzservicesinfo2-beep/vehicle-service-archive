import { useEffect, useState } from 'react'
import { supabase } from '../lib/supabase'

export default function DataCentreGate({ userId, eligible }) {
  const [status, setStatus] = useState('checking')

  useEffect(() => {
    let active = true
    let version = 0

    async function checkAccess() {
      const current = ++version
      if (!eligible || !userId) {
        setStatus('denied')
        return
      }
      setStatus('checking')
      try {
        const { data, error } = await supabase
          .from('data_centre_access')
          .select('user_id')
          .eq('user_id', userId)
          .maybeSingle()
        if (active && current === version) {
          setStatus(!error && data?.user_id === userId ? 'allowed' : 'denied')
        }
      } catch {
        if (active && current === version) setStatus('denied')
      }
    }

    checkAccess()
    window.addEventListener('focus', checkAccess)
    return () => {
      active = false
      version += 1
      window.removeEventListener('focus', checkAccess)
    }
  }, [userId, eligible])

  const allowed = eligible && status === 'allowed'

  return (
    <main className="workshop-dashboard">
      <div className="workshop-dashboard-container">
        <header className="dashboard-topbar">
          <div>
            <span className="dashboard-eyebrow">DZ Services</span>
            <h1>{allowed ? 'Data Centre' : status === 'checking' && eligible ? 'Checking access…' : 'Access Denied'}</h1>
          </div>
          <a className="dashboard-secondary-action" href="/">Back to Archive</a>
        </header>
        <section className="dashboard-panel" aria-live="polite">
          {allowed ? (
            <p>The restricted Data Centre foundation is ready. Labour Data and Parts Price Data will be added in the next development stage.</p>
          ) : status === 'checking' && eligible ? (
            <p>Verifying your account permissions.</p>
          ) : (
            <p>This account does not have permission to access internal pricing data.</p>
          )}
        </section>
      </div>
    </main>
  )
}
