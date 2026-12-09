import { Loader2 } from 'lucide-react'
import { lazy, Suspense, type ReactNode } from 'react'
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom'
import { Layout } from './components/Layout'
import { t } from './lib/i18n'
import { usePrefs } from './lib/prefs'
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

function Loading({ children }: { children?: ReactNode }) {
  return (
    <div className="flex min-h-[50vh] flex-col items-center justify-center gap-3 text-sm text-gray-500">
      <Loader2 className="h-6 w-6 animate-spin text-brand-600" />
      {children ?? t('Loading…')}
    </div>
  )
}

export default function App() {
  const snap = useStore((s) => s.snap)
  const lang = usePrefs((s) => s.lang)
  if (!snap)
    return (
      <div className="min-h-screen bg-gray-50">
        <Loading>
          <span>{t('Connecting to the farm server…')}</span>
          <span className="max-w-sm text-center text-xs text-gray-500">
            {t('On first start the server generates 30 days of simulated history. This takes about 15 seconds.')}
          </span>
        </Loading>
      </div>
    )
  return (
    <BrowserRouter>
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
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Routes>
    </BrowserRouter>
  )
}
