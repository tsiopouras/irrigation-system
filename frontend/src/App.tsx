import { Loader2 } from 'lucide-react'
import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react'
import { BrowserRouter, MemoryRouter, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import { Layout } from './components/Layout'
import { t } from './lib/i18n'
import { usePrefs } from './lib/prefs'
import { ENGINE } from './lib/engine'
import { hashFor, pathFor, PREVIEW } from './lib/preview'
import { signIn, useStore } from './lib/store'
import { ApiError } from './lib/api'
import Overview from './pages/Overview'

const Monitoring = lazy(() => import('./pages/Monitoring'))
const Zones = lazy(() => import('./pages/Zones'))
const ZoneDetail = lazy(() => import('./pages/ZoneDetail'))
const Equipment = lazy(() => import('./pages/Equipment'))
const MapPage = lazy(() => import('./pages/MapPage'))
const Weather = lazy(() => import('./pages/Weather'))
const Alerts = lazy(() => import('./pages/Alerts'))
const Reports = lazy(() => import('./pages/Reports'))
const Schedules = lazy(() => import('./pages/Schedules'))
const Admin = lazy(() => import('./pages/Admin'))
const SettingsPage = lazy(() => import('./pages/Settings'))
const Setup = lazy(() => import('./pages/Setup'))
const Water = lazy(() => import('./pages/Water'))
const CropHealth = lazy(() => import('./pages/CropHealth'))

function Loading({ children }: { children?: ReactNode }) {
  return (
    <div className="flex min-h-[50vh] flex-col items-center justify-center gap-3 text-sm text-gray-500">
      <Loader2 className="h-6 w-6 animate-spin text-brand-600" />
      {children ?? t('Loading…')}
    </div>
  )
}

/** Preview build: keep the page in step with a plain #name in the address (the artifact viewer allows only that). */
function HashSync() {
  const loc = useLocation()
  const nav = useNavigate()
  const current = useRef(loc.pathname)
  useEffect(() => {
    current.current = loc.pathname
    const h = hashFor(loc.pathname)
    if (location.hash.slice(1) !== h) location.hash = h
  }, [loc.pathname])
  useEffect(() => {
    const onHash = () => {
      const p = pathFor(location.hash)
      if (p !== current.current) nav(p)
    }
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [nav])
  return null
}

function Router({ children }: { children: ReactNode }) {
  if (PREVIEW)
    return (
      <MemoryRouter initialEntries={[pathFor(location.hash)]}>
        <HashSync />
        {children}
      </MemoryRouter>
    )
  return <BrowserRouter>{children}</BrowserRouter>
}

/** Where the live app is published (GitHub Pages). */
const LIVE_APP_URL = 'https://tsiopouras.github.io/irrigation-app/'

function SignIn() {
  const session = useStore((s) => s.session)
  const accounts = session?.mode === 'accounts'
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError('')
    try {
      await signIn(password, accounts ? username : undefined)
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="flex min-h-screen items-center justify-center bg-gray-50 p-6">
      <form onSubmit={submit} className="w-full max-w-sm space-y-3 rounded-lg border border-gray-200 bg-surface p-5 shadow-sm">
        <div className="text-lg font-semibold">{t('Smart Irrigation')}</div>
        <p className="text-sm text-gray-600">{t(accounts ? 'Sign in with your account.' : 'Enter the password of this farm server.')}</p>
        {accounts && (
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-gray-600">{t('Username')}</span>
            <input autoComplete="username" autoFocus value={username} onChange={(e) => setUsername(e.target.value)} className="block w-full rounded-md border border-gray-300 bg-surface px-2.5 py-2 text-sm focus:border-brand-500 focus:ring-2 focus:ring-brand-500/20 focus:outline-none" />
          </label>
        )}
        <label className="block">
          <span className="mb-1 block text-xs font-medium text-gray-600">{t('Password')}</span>
          <input type="password" autoComplete="current-password" autoFocus={!accounts} value={password} onChange={(e) => setPassword(e.target.value)} className="block w-full rounded-md border border-gray-300 bg-surface px-2.5 py-2 text-sm focus:border-brand-500 focus:ring-2 focus:ring-brand-500/20 focus:outline-none" />
        </label>
        {error && <p className="text-sm text-red-700">{t(error)}</p>}
        <button type="submit" disabled={busy || !password || (accounts && !username)} className="w-full rounded-md bg-accent px-3 py-2 text-sm font-medium text-white hover:bg-accent-strong disabled:opacity-50">
          {t(busy ? 'Signing in…' : 'Sign in')}
        </button>
      </form>
    </div>
  )
}

function StartScreen() {
  const stage = useStore((s) => s.engineStage)
  const error = useStore((s) => s.engineError)
  if (ENGINE && error)
    return (
      <div className="flex min-h-screen items-center justify-center bg-gray-50 p-6">
        <div className="max-w-md rounded-lg border border-red-200 bg-surface p-5 text-sm">
          <div className="font-semibold text-red-700">{t('The farm engine could not start here.')}</div>
          {error === 'BLOCKED' ? (
            <>
              <p className="mt-2 text-gray-700">{t('This page is not allowed to download the engine it needs (Python for the browser). The live app has to be opened from its own address instead.')}</p>
              <a href={LIVE_APP_URL} className="mt-3 inline-block rounded-md bg-accent px-3 py-2 font-medium text-white hover:bg-accent-strong">
                {t('Open the live app')}
              </a>
              <p className="mt-1 text-xs text-gray-500">{LIVE_APP_URL}</p>
            </>
          ) : (
            <>
              <p className="mt-2 text-gray-700">{t('It needs a recent browser with WebAssembly (Chrome, Edge, Firefox or Safari from the last two years). Reloading the page often helps.')}</p>
              <p className="mt-2 text-xs text-gray-500">{error}</p>
            </>
          )}
        </div>
      </div>
    )
  return (
    <div className="min-h-screen bg-gray-50">
      <Loading>
        {ENGINE ? (
          <>
            <span>{t(stage || 'Downloading the farm engine…')}</span>
            <span className="max-w-sm text-center text-xs text-gray-500">{t('The whole platform runs in your browser: the first visit downloads about 15 MB, later visits start faster.')}</span>
          </>
        ) : (
          <>
            <span>{t('Connecting to the farm server…')}</span>
            <span className="max-w-sm text-center text-xs text-gray-500">{t('On first start the server generates 30 days of simulated history. This takes about 15 seconds.')}</span>
          </>
        )}
      </Loading>
    </div>
  )
}

export default function App() {
  const snap = useStore((s) => s.snap)
  const lang = usePrefs((s) => s.lang)
  const needLogin = useStore((s) => s.needLogin)
  if (needLogin) return <SignIn />
  if (!snap) return <StartScreen />
  return (
    <Router>
      <Routes key={lang}>
        <Route element={<Layout />}>
          <Route index element={<Overview />} />
          <Route path="monitoring" element={<Suspense fallback={<Loading />}><Monitoring /></Suspense>} />
          <Route path="zones" element={<Suspense fallback={<Loading />}><Zones /></Suspense>} />
          <Route path="zones/:id" element={<Suspense fallback={<Loading />}><ZoneDetail /></Suspense>} />
          <Route path="equipment" element={<Suspense fallback={<Loading />}><Equipment /></Suspense>} />
          <Route path="map" element={<Suspense fallback={<Loading />}><MapPage /></Suspense>} />
          <Route path="weather" element={<Suspense fallback={<Loading />}><Weather /></Suspense>} />
          <Route path="alerts" element={<Suspense fallback={<Loading />}><Alerts /></Suspense>} />
          <Route path="reports" element={<Suspense fallback={<Loading />}><Reports /></Suspense>} />
          <Route path="schedules" element={<Suspense fallback={<Loading />}><Schedules /></Suspense>} />
          <Route path="admin" element={<Suspense fallback={<Loading />}><Admin /></Suspense>} />
          <Route path="settings" element={<Suspense fallback={<Loading />}><SettingsPage /></Suspense>} />
          <Route path="setup" element={<Suspense fallback={<Loading />}><Setup /></Suspense>} />
          <Route path="water" element={<Suspense fallback={<Loading />}><Water /></Suspense>} />
          <Route path="crop-health" element={<Suspense fallback={<Loading />}><CropHealth /></Suspense>} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Routes>
    </Router>
  )
}
