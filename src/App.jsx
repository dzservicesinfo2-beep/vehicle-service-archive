import { useEffect, useState } from 'react'
import { supabase } from './lib/supabase'
import './App.css'

import Login from './pages/Login'
import ResetPassword from './pages/ResetPassword'
import VehicleSearch from './pages/VehicleSearch'
import CustomerDashboard from './pages/CustomerDashboard'
import CustomerManagement from './pages/CustomerManagement'
import ServiceReminders from './pages/ServiceReminders'
import Dashboard from './pages/Dashboard'
import NewVehicle from './pages/NewVehicle'
import DataCentreGate from './pages/DataCentreGate'

function App() {
  const isResetPasswordPage =
    window.location.pathname === '/reset-password'

  const [session, setSession] = useState(null)
  const [profile, setProfile] = useState(null)
  const [loadingProfile, setLoadingProfile] =
    useState(true)

  const [employeePage, setEmployeePage] =
    useState('dashboard')

  useEffect(() => {
    if (isResetPasswordPage) {
      setLoadingProfile(false)
      return
    }

    let active = true
    let currentUserId = null
    let requestVersion = 0
    let receivedAuthEvent = false
    let pendingProfileTimer = null

    function cancelPendingProfile() {
      if (pendingProfileTimer !== null) {
        window.clearTimeout(pendingProfileTimer)
        pendingProfileTimer = null
      }
    }

    async function loadProfile(authUserId, version) {
      if (!active || version !== requestVersion) return

      try {
        const { data, error } = await supabase
          .from('profiles')
          .select('*')
          .eq('auth_user_id', authUserId)
          .eq('active', true)
          .single()

        if (!active || version !== requestVersion || currentUserId !== authUserId) return

        setProfile(error ? null : data)
      } catch {
        if (!active || version !== requestVersion || currentUserId !== authUserId) return
        setProfile(null)
      } finally {
        if (active && version === requestVersion && currentUserId === authUserId) {
          setLoadingProfile(false)
        }
      }
    }

    function applySession(currentSession) {
      if (!active) return

      const nextUserId = currentSession?.user?.id || null
      const accountChanged = currentUserId !== nextUserId
      currentUserId = nextUserId
      setSession(currentSession)

      cancelPendingProfile()
      const version = ++requestVersion

      if (!nextUserId) {
        setProfile(null)
        setEmployeePage('dashboard')
        setLoadingProfile(false)
        return
      }

      // Only a new account should replace the mounted workspace with a
      // loading screen. Supabase can emit SIGNED_IN again on browser focus.
      // Refresh the same account's permissions in the background so filters,
      // open vehicles, edit forms and scroll position are not reset.
      if (accountChanged) {
        setProfile(null)
        setEmployeePage('dashboard')
        setLoadingProfile(true)
      }

      // Do not call another Supabase API directly inside its auth callback.
      pendingProfileTimer = window.setTimeout(() => {
        pendingProfileTimer = null
        loadProfile(nextUserId, version)
      }, 0)
    }

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange(
      (_event, currentSession) => {
        if (!active) return
        receivedAuthEvent = true
        applySession(currentSession)
      }
    )

    async function loadInitialSession() {
      try {
        const { data, error } = await supabase.auth.getSession()
        if (!active || receivedAuthEvent) return
        applySession(error ? null : data.session)
      } catch {
        if (active && !receivedAuthEvent) applySession(null)
      }
    }

    loadInitialSession()

    return () => {
      active = false
      requestVersion += 1
      cancelPendingProfile()
      subscription.unsubscribe()
    }
  }, [isResetPasswordPage])

  if (isResetPasswordPage) {
    return <ResetPassword />
  }

  if (!session) {
    return <Login />
  }

  if (loadingProfile) {
    return (
      <main className="login-page">
        <div className="login-card">
          <p>Loading account...</p>
        </div>
      </main>
    )
  }

  if (!profile || profile.auth_user_id !== session.user.id) {
    return (
      <main className="login-page">
        <div className="login-card">
          <h1>Access Denied</h1>

          <p>
            This account does not have an active Vehicle
            Service Archive profile.
          </p>

          <button
            type="button"
            onClick={async () => {
              await supabase.auth.signOut()
            }}
          >
            Logout
          </button>
        </div>
      </main>
    )
  }

  // The protected Data Centre route checks its own database allowlist.
  if (window.location.pathname.replace(/\/$/, '') === '/data-centre') {
    return (
      <DataCentreGate
        key={session.user.id + ':' + profile.role}
        userId={session.user.id}
        eligible={profile.active === true && ['admin', 'employee'].includes(profile.role)}
      />
    )
  }

  if (profile.role === 'customer') {
    return <CustomerDashboard />
  }

  if (
    profile.role !== 'admin' &&
    profile.role !== 'employee'
  ) {
    return (
      <main className="login-page">
        <div className="login-card">
          <h1>Access Denied</h1>

          <p>This account role is not permitted.</p>

          <button
            type="button"
            onClick={async () => {
              await supabase.auth.signOut()
            }}
          >
            Logout
          </button>
        </div>
      </main>
    )
  }

  const canDeleteVehicle =
    profile.role === 'admin'

  if (employeePage === 'customer-management') {
    return (
      <CustomerManagement
        backToDashboard={() =>
          setEmployeePage('dashboard')
        }
      />
    )
  }

  if (employeePage === 'service-reminders') {
    return (
      <ServiceReminders
        backToDashboard={() =>
          setEmployeePage('dashboard')
        }
        openVehicleSearch={() =>
          setEmployeePage('vehicle-search')
        }
      />
    )
  }

  if (employeePage === 'vehicle-search') {
    return (
      <VehicleSearch
        backToDashboard={() =>
          setEmployeePage('dashboard')
        }
        canDeleteVehicle={canDeleteVehicle}
      />
    )
  }

  if (employeePage === 'new-vehicle') {
    return (
      <NewVehicle
        backToDashboard={() =>
          setEmployeePage('dashboard')
        }
        openVehicleSearch={() =>
          setEmployeePage('vehicle-search')
        }
      />
    )
  }

  return (
    <Dashboard
      key={session.user.id}
      userId={session.user.id}
      openVehicleSearch={() =>
        setEmployeePage('vehicle-search')
      }
      openNewVehicle={() =>
        setEmployeePage('new-vehicle')
      }
      openCustomerManagement={() =>
        setEmployeePage('customer-management')
      }
      openServiceReminders={() =>
        setEmployeePage('service-reminders')
      }
      isAdmin={
        profile.role === 'admin' ||
        profile.role === 'employee'
      }
    />
  )
}

export default App