import { Loader2 } from 'lucide-react'
import { lazy, Suspense, useEffect, useRef, type ReactNode } from 'react'
import { BrowserRouter, MemoryRouter, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import { Layout } from './components/Layout'
import { t } from './lib/i18n'
import { usePrefs } from './lib/prefs'
import { ENGINE } from './lib/engine'
import { hashFor, pathFor, PREVIEW } from './lib/preview'
import { useStore } from './lib/store'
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
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Routes>
    </Router>
  )
}
