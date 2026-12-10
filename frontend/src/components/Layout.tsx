import clsx from 'clsx'
import {
  Bell,
  CalendarClock,
  ChevronDown,
  Cpu,
  FileText,
  FlaskConical,
  Gauge,
  LayoutDashboard,
  Map as MapIcon,
  Plus,
  MapPinned,
  Moon,
  Sun,
  SunMoon,
  Menu,
  CloudSun,
  Coins,
  Leaf,
  Settings,
  Siren,
  Sprout,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom'
import { api } from '../lib/api'
import { ago, fmtClock } from '../lib/format'
import { usePrefs } from '../lib/prefs'
import { resetEngineFarm } from '../lib/engine'
import { PREVIEW } from '../lib/preview'
import { runAction, signOut, switchFarm, useCan, useCurrentUser, useSnap, useStore } from '../lib/store'
import { DeviceDrawer } from './DeviceDrawer'
import { Button, ConfirmHost, Modal, SeverityIcon, ToastHost } from './ui'
import { t as _t, tx as _tx, v as _v } from '../lib/i18n'

export const NAV: { to: string; label: string; icon: ReactNode; minRole?: 'admin' }[] = [
  { to: '/', label: 'Overview', icon: <LayoutDashboard className="h-4 w-4" /> },
  { to: '/monitoring', label: 'Live Monitoring', icon: <Gauge className="h-4 w-4" /> },
  { to: '/zones', label: 'Irrigation Zones', icon: <Sprout className="h-4 w-4" /> },
  { to: '/equipment', label: 'Equipment', icon: <Cpu className="h-4 w-4" /> },
  { to: '/map', label: 'Map', icon: <MapIcon className="h-4 w-4" /> },
  { to: '/weather', label: 'Weather', icon: <CloudSun className="h-4 w-4" /> },
  { to: '/alerts', label: 'Alerts', icon: <Siren className="h-4 w-4" /> },
  { to: '/water', label: 'Water & costs', icon: <Coins className="h-4 w-4" /> },
  { to: '/crop-health', label: 'Crop health', icon: <Leaf className="h-4 w-4" /> },
  { to: '/reports', label: 'Reports', icon: <FileText className="h-4 w-4" /> },
  { to: '/schedules', label: 'Irrigation Schedules', icon: <CalendarClock className="h-4 w-4" /> },
  { to: '/setup', label: 'Farm setup', icon: <MapPinned className="h-4 w-4" />, minRole: 'admin' },
  { to: '/admin', label: 'Administration', icon: <FlaskConical className="h-4 w-4" /> },
  { to: '/settings', label: 'Settings', icon: <Settings className="h-4 w-4" /> },
]

function SideNav({ onNavigate }: { onNavigate?: () => void }) {
  const snap = useSnap()
  const active = snap.alert_counts.critical + snap.alert_counts.warning
  return (
    <nav className="flex flex-col gap-0.5 p-2" aria-label={_t('Main')}>
      {NAV.map((n) => (
        <NavLink
          key={n.to}
          to={n.to}
          end={n.to === '/'}
          onClick={onNavigate}
          className={({ isActive }) =>
            clsx(
              'flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm font-medium transition-colors',
              isActive ? 'bg-accent text-white' : 'text-gray-700 hover:bg-gray-100',
            )
          }
        >
          {n.icon}
          <span className="flex-1">{_tx(n.label)}</span>
          {_tx(n.to === '/alerts' && active > 0 && (
            <span className={clsx('num rounded-full px-1.5 text-xs', snap.alert_counts.critical ? 'bg-danger text-white' : 'bg-warn text-white')}>{active}</span>
          ))}
        </NavLink>
      ))}
    </nav>
  )
}

function Popover({ button, children, align = 'right' }: { button: (open: boolean, toggle: () => void) => ReactNode; children: (close: () => void) => ReactNode; align?: 'left' | 'right' }) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const h = (e: MouseEvent) => ref.current && !ref.current.contains(e.target as Node) && setOpen(false)
    document.addEventListener('mousedown', h)
    return () => document.removeEventListener('mousedown', h)
  }, [open])
  return (
    <div className="relative" ref={ref}>
      {button(open, () => setOpen(!open))}
      {_tx(open && (
        <div className={clsx('absolute top-full z-[1000] mt-1.5 w-[min(22rem,calc(100vw-1rem))] rounded-lg border border-gray-200 bg-surface shadow-lg', align === 'right' ? 'right-0' : 'left-0')}>
          {children(() => setOpen(false))}
        </div>
      ))}
    </div>
  )
}

function Notifications() {
  const snap = useSnap()
  const n = snap.notifications
  return (
    <Popover
      button={(_, toggle) => (
        <button onClick={toggle} className="relative rounded-md p-2 text-gray-600 hover:bg-gray-100" aria-label={_tx(`Notifications, ${n.unread} unread`)}>
          <Bell className="h-5 w-5" />
          {_tx(n.unread > 0 && <span className="num absolute top-1 right-1 min-w-4 rounded-full bg-danger px-1 text-center text-[10px] leading-4 text-white">{_tx(n.unread > 99 ? '99+' : n.unread)}</span>)}
        </button>
      )}
    >
      {(close) => (
        <div>
          <div className="flex items-center justify-between border-b border-gray-100 px-3 py-2">
            <span className="text-sm font-semibold">{_t('Notifications')}</span>
            <SoundToggle />
            {_tx(n.unread > 0 && (
              <button className="text-xs font-medium text-water-700 hover:underline" onClick={() => api.post('/api/notifications/read').catch(() => undefined)}>
                {_t('Mark all read')}
              </button>
            ))}
          </div>
          <ul className="max-h-96 divide-y divide-gray-100 overflow-y-auto">
            {_tx(n.items.length === 0 && <li className="p-4 text-center text-sm text-gray-500">{_t('No notifications.')}</li>)}
            {n.items.slice(0, 20).map((i) => (
              <li key={i.id}>
                <Link to="/alerts" onClick={close} className={clsx('flex gap-2 px-3 py-2 hover:bg-gray-50', !i.read && 'bg-water-50/50')}>
                  <SeverityIcon severity={i.severity} className="mt-0.5 h-4 w-4 shrink-0" />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm text-gray-900">{_tx(i.title)}</div>
                    <div className="text-xs text-gray-500">
                      {_tx(i.kind === 'resolved' ? 'Resolved' : i.kind === 'escalated' ? 'Escalated' : 'New')} · {ago(i.ts, snap.sim.now)}
                    </div>
                  </div>
                  {_tx(!i.read && <span className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-water-500" />)}
                </Link>
              </li>
            ))}
          </ul>
          <div className="border-t border-gray-100 px-3 py-2 text-xs text-gray-500">{_t('In-app notifications are active. Email, push and webhook channels are prepared but not connected (Settings).')}</div>
        </div>
      )}
    </Popover>
  )
}

function FarmSwitcher() {
  const snap = useSnap()
  const isAdmin = useCan('admin')
  const [adding, setAdding] = useState(false)
  const farms = snap.farms ?? []
  const label = <span className="truncate text-sm font-semibold text-gray-900 sm:text-base">{_tx(snap.farm.name)}</span>
  if (farms.length <= 1 && !isAdmin) return label
  return (
    <>
      <Popover
        button={(_, toggle) => (
          <button onClick={toggle} className="flex min-w-0 items-center gap-1 rounded-md px-1 py-0.5 hover:bg-gray-100" aria-label={_t('Switch farm')}>
            {label}
            <ChevronDown className="h-4 w-4 shrink-0 text-gray-500" />
          </button>
        )}
        align="left"
      >
        {(close) => (
          <div className="w-72 p-2">
            <div className="px-2 py-1 text-xs font-medium text-gray-500">{_t('Farms')}</div>
            {farms.map((f) => (
              <button
                key={f.id}
                onClick={() => {
                  close()
                  if (f.id !== snap.farm_ref) switchFarm(f.id === farms.find((x) => x.default)?.id ? '' : f.id)
                }}
                className={clsx('flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-gray-100', f.id === snap.farm_ref && 'bg-brand-50')}
              >
                <span className="min-w-0">
                  <span className="block truncate font-medium">{_tx(f.name)}</span>
                  <span className="block text-xs text-gray-500">{_t(f.is_demo ? 'Demo farm' : '{a} zones · {b} devices', { a: _v(f.zones), b: _v(f.devices) })}</span>
                </span>
                {(f.alerts.critical > 0 || f.alerts.warning > 0) && (
                  <span className={clsx('shrink-0 rounded px-1.5 text-xs font-semibold text-white', f.alerts.critical ? 'bg-danger' : 'bg-warn')}>{f.alerts.critical || f.alerts.warning}</span>
                )}
              </button>
            ))}
            {isAdmin && (
              <button onClick={() => { close(); setAdding(true) }} className="mt-1 flex w-full items-center gap-2 rounded-md border-t border-gray-100 px-2 py-2 text-left text-sm font-medium text-gray-700 hover:bg-gray-100">
                <Plus className="h-4 w-4" /> {_t('Add a farm')}
              </button>
            )}
          </div>
        )}
      </Popover>
      {adding && <AddFarmModal onClose={() => setAdding(false)} />}
    </>
  )
}

function AddFarmModal({ onClose }: { onClose: () => void }) {
  const navigate = useNavigate()
  const [name, setName] = useState('')
  const [kind, setKind] = useState<'blank' | 'demo'>('blank')
  const [busy, setBusy] = useState(false)
  const create = async () => {
    setBusy(true)
    const tz = (() => {
      try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
      } catch {
        return 'UTC'
      }
    })()
    const r = await runAction(() => api.post<{ id: string }>('/api/farms', { name: name.trim(), kind, timezone: tz }), { success: 'Farm added', failure: 'The farm could not be added' })
    setBusy(false)
    if (r) {
      onClose()
      switchFarm(r.id)
      navigate(kind === 'blank' ? '/setup' : '/')
    }
  }
  return (
    <Modal open onClose={onClose} title="Add a farm" footer={<><Button onClick={onClose}>{_t('Cancel')}</Button><Button variant="primary" onClick={create} disabled={!name.trim() || busy}>{_t(busy ? 'Adding…' : 'Add farm')}</Button></>}>
      <div className="space-y-3">
        <label className="block">
          <span className="mb-1 block text-xs font-medium text-gray-600">{_t('Farm name')}</span>
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} autoFocus className="block w-full rounded-md border border-gray-300 bg-surface px-2.5 py-1.5 text-sm" />
        </label>
        <fieldset className="space-y-2">
          <legend className="mb-1 text-xs font-medium text-gray-600">{_t('Start with')}</legend>
          {(['blank', 'demo'] as const).map((k) => (
            <label key={k} className={clsx('flex cursor-pointer items-start gap-2 rounded-md border p-2.5 text-sm', kind === k ? 'border-accent bg-brand-50' : 'border-gray-200')}>
              <input type="radio" name="kind" checked={kind === k} onChange={() => setKind(k)} className="mt-0.5 accent-brand-700" />
              <span>
                <span className="block font-medium">{_t(k === 'blank' ? 'An empty farm' : 'A copy of the demo farm')}</span>
                <span className="block text-xs text-gray-500">{_t(k === 'blank' ? 'Then draw it on the map in Farm setup.' : 'Simulated, with a few days of history, to try things out.')}</span>
              </span>
            </label>
          ))}
        </fieldset>
        <p className="text-xs text-gray-500">{_t('Each farm has its own map, devices, schedules, alerts, history and device key. All farms keep running in the background.')}</p>
      </div>
    </Modal>
  )
}

function UserMenu() {
  const snap = useSnap()
  const user = useCurrentUser()
  const setUser = useStore((s) => s.setUser)
  const signedIn = useStore((s) => s.signedIn)
  const session = useStore((s) => s.session)
  const accounts = session?.mode === 'accounts'
  const [pw, setPw] = useState(false)
  return (
    <>
      <Popover
        button={(_, toggle) => (
          <button onClick={toggle} className="flex items-center gap-2 rounded-md py-1 pr-1.5 pl-1 hover:bg-gray-100">
            <span className="flex h-7 w-7 items-center justify-center rounded-full bg-brand-100 text-xs font-semibold text-brand-800">
              {user?.name.split(' ').map((p) => p[0]).join('').slice(0, 2).toUpperCase()}
            </span>
            <span className="hidden text-left leading-tight xl:block">
              <span className="block text-sm font-medium text-gray-900">{_tx(user?.name)}</span>
              <span className="block text-xs text-gray-500 capitalize">{_t(user?.role ?? '')}</span>
            </span>
            <ChevronDown className="hidden h-4 w-4 text-gray-500 xl:block" />
          </button>
        )}
      >
        {(close) =>
          accounts ? (
            <div className="w-64 p-2">
              <div className="px-2 py-1.5">
                <div className="text-sm font-medium">{session?.account?.name}</div>
                <div className="text-xs text-gray-500">
                  {session?.account?.username} · {_t(user?.role ?? '')}
                  {session?.account?.is_admin && ` · ${_t('installation administrator')}`}
                </div>
              </div>
              <button onClick={() => { close(); setPw(true) }} className="w-full rounded-md px-2 py-2 text-left text-sm hover:bg-gray-100">
                {_t('Change password')}
              </button>
              <button onClick={() => signOut()} className="w-full rounded-md border-t border-gray-100 px-2 py-2 text-left text-sm font-medium text-gray-700 hover:bg-gray-100">
                {_t('Sign out')}
              </button>
            </div>
          ) : (
            <div className="p-2">
              <div className="px-2 py-1.5 text-xs text-gray-500">{_t(signedIn ? 'Switch user to work with that role.' : 'Demo sign-in: switch user to see what each role can do. There is no password in this demo.')}</div>
              {snap.users.map((u) => (
                <button
                  key={u.id}
                  onClick={() => {
                    setUser(u.id)
                    close()
                  }}
                  className={clsx('flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left text-sm hover:bg-gray-100', u.id === user?.id && 'bg-brand-50')}
                >
                  <span>
                    <span className="block font-medium">{_tx(u.name)}</span>
                    <span className="block text-xs text-gray-500">{_tx(u.title)}</span>
                  </span>
                  <span className="text-xs text-gray-500 capitalize">{_t(u.role)}</span>
                </button>
              ))}
              {signedIn && (
                <button onClick={() => signOut()} className="mt-1 w-full rounded-md border-t border-gray-100 px-2 py-2 text-left text-sm font-medium text-gray-700 hover:bg-gray-100">
                  {_t('Sign out')}
                </button>
              )}
            </div>
          )
        }
      </Popover>
      {pw && <PasswordModal onClose={() => setPw(false)} />}
    </>
  )
}

function PasswordModal({ onClose }: { onClose: () => void }) {
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [again, setAgain] = useState('')
  const mismatch = next.length > 0 && again.length > 0 && next !== again
  const save = async () => {
    if (await runAction(() => api.post('/api/account/password', { current, new: next }), { success: 'Password changed', failure: 'The password was not changed' })) onClose()
  }
  const field = 'block w-full rounded-md border border-gray-300 bg-surface px-2.5 py-1.5 text-sm'
  return (
    <Modal open onClose={onClose} title="Change password" footer={<><Button onClick={onClose}>{_t('Cancel')}</Button><Button variant="primary" onClick={save} disabled={!current || next.length < 8 || next !== again}>{_t('Change password')}</Button></>}>
      <div className="space-y-3">
        <label className="block">
          <span className="mb-1 block text-xs font-medium text-gray-600">{_t('Current password')}</span>
          <input type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} className={field} />
        </label>
        <label className="block">
          <span className="mb-1 block text-xs font-medium text-gray-600">{_t('New password (at least 8 characters)')}</span>
          <input type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} className={field} />
        </label>
        <label className="block">
          <span className="mb-1 block text-xs font-medium text-gray-600">{_t('New password again')}</span>
          <input type="password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} className={field} />
        </label>
        {mismatch && <p className="text-xs text-red-700">{_t('The two new passwords are different.')}</p>}
        <p className="text-xs text-gray-500">{_t('Other devices where you are signed in are signed out.')}</p>
      </div>
    </Modal>
  )
}

/** Language (ΕΛ/EN) and theme (system → light → dark) switches. */
export function DisplayToggles() {
  const { theme, lang, dark, setTheme, setLang } = usePrefs()
  const next = theme === 'system' ? 'light' : theme === 'light' ? 'dark' : 'system'
  const label = { system: 'Theme: automatic', light: 'Theme: light', dark: 'Theme: dark' }[theme]
  return (
    <div className="flex items-center">
      <button
        onClick={() => setLang(lang === 'el' ? 'en' : 'el')}
        className="rounded-md px-2 py-2 text-xs font-semibold text-gray-700 hover:bg-gray-100"
        aria-label={_tx(lang === 'el' ? 'Switch to English' : 'Αλλαγή σε Ελληνικά')}
        title={_tx(lang === 'el' ? 'English' : 'Ελληνικά')}
      >
        {_tx(lang === 'el' ? 'EN' : 'ΕΛ')}
      </button>
      <button onClick={() => setTheme(next)} className="rounded-md p-2 text-gray-600 hover:bg-gray-100" aria-label={_t(label)} title={_t(label)}>
        {_tx(theme === 'system' ? <SunMoon className="h-5 w-5" /> : dark ? <Moon className="h-5 w-5" /> : <Sun className="h-5 w-5" />)}
      </button>
    </div>
  )
}

function SoundToggle() {
  const sound = usePrefs((s) => s.sound)
  const setSound = usePrefs((s) => s.setSound)
  return (
    <label className="ml-auto mr-3 flex items-center gap-1.5 text-xs text-gray-600" title={_t('Play a sound when a new critical alert appears')}>
      <input type="checkbox" className="accent-brand-700" checked={sound} onChange={(e) => setSound(e.target.checked)} />
      {_t('Sound')}
    </label>
  )
}

function Topbar({ onMenu }: { onMenu: () => void }) {
  const snap = useSnap()
  const connected = useStore((s) => s.connected)
  const { critical, warning } = snap.alert_counts
  return (
    <header className="sticky top-0 z-[900] flex h-14 items-center gap-2 border-b border-gray-200 bg-surface px-2 sm:px-4">
      <button className="rounded-md p-2 text-gray-600 hover:bg-gray-100 lg:hidden" onClick={onMenu} aria-label={_t('Open menu')}>
        <Menu className="h-5 w-5" />
      </button>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <FarmSwitcher />
          {(() => {
            const real = snap.devices.filter((d) => d.source === 'external').length
            if (real === snap.devices.length && real > 0) return null
            return (
              <span className="hidden shrink-0 rounded bg-violet-50 px-1.5 py-0.5 text-[10px] font-semibold tracking-wide text-violet-700 ring-1 ring-violet-200 ring-inset sm:inline" title={_t(real ? 'Some devices are simulated; the others are real devices.' : 'All devices and readings are simulated. No real equipment is connected.')}>
                {_t(real ? 'PART SIMULATED' : 'SIMULATION')}
              </span>
            )
          })()}
        </div>
        <div className="num truncate text-xs text-gray-500" title={_t('Simulation clock')}>
          {fmtClock(snap.sim.now)} · {_tx(snap.sim.running ? `${snap.sim.speed}× speed` : 'paused')}
        </div>
      </div>
      {PREVIEW ? (
        <span className="hidden shrink-0 rounded-full bg-violet-50 px-2 py-1 text-xs font-medium text-violet-700 sm:inline" title={_t('The whole platform runs in this browser')}>
          {_t('In your browser')}
        </span>
      ) : (
      <div
        className={clsx('hidden shrink-0 items-center gap-1.5 rounded-full px-2 py-1 text-xs font-medium sm:flex', connected ? 'bg-brand-50 text-brand-700' : 'bg-red-50 text-red-700')}
        title={_tx(connected ? 'Live connection to the farm server is working' : 'Connection lost. Reconnecting…')}
      >
        {_tx(connected ? <Wifi className="h-3.5 w-3.5" /> : <WifiOff className="h-3.5 w-3.5" />)}
        {_tx(connected ? 'Live' : 'Reconnecting')}
      </div>
      )}
      <Link to="/alerts" className="flex shrink-0 items-center gap-1 rounded-md px-1.5 py-1 hover:bg-gray-100" title={_t('Active alerts')}>
        {_tx(critical > 0 && (
          <span className="num flex items-center gap-1 rounded bg-danger px-1.5 py-0.5 text-xs font-semibold text-white">
            <SeverityIcon severity="critical" className="h-3.5 w-3.5 text-white" /> {critical}
          </span>
        ))}
        {_tx(warning > 0 && (
          <span className="num flex items-center gap-1 rounded bg-warn px-1.5 py-0.5 text-xs font-semibold text-white">
            <SeverityIcon severity="warning" className="h-3.5 w-3.5 text-white" /> {warning}
          </span>
        ))}
        {_tx(critical + warning === 0 && <span className="text-xs text-brand-700"><SeverityIcon severity="ok" className="h-4 w-4 sm:hidden" /><span className="hidden sm:inline">{_t('No active alerts')}</span></span>)}
      </Link>
      <DisplayToggles />
      <Notifications />
      <UserMenu />
    </header>
  )
}

const MOBILE_TABS = ['/', '/alerts', '/zones', '/map']

function MobileTabs({ onMore }: { onMore: () => void }) {
  const snap = useSnap()
  return (
    <nav className="fixed inset-x-0 bottom-0 z-[900] grid grid-cols-5 border-t border-gray-200 bg-surface pb-[env(safe-area-inset-bottom)] lg:hidden" aria-label={_t('Quick')}>
      {MOBILE_TABS.map((to) => {
        const n = NAV.find((x) => x.to === to)!
        return (
          <NavLink key={to} to={to} end={to === '/'} className={({ isActive }) => clsx('relative flex flex-col items-center gap-0.5 py-2 text-[11px] font-medium', isActive ? 'text-brand-700' : 'text-gray-500')}>
            {n.icon}
            {_t(n.label === 'Irrigation Zones' ? 'Zones' : n.label)}
            {_tx(to === '/alerts' && snap.alert_counts.critical + snap.alert_counts.warning > 0 && (
              <span className={clsx('num absolute top-1 left-1/2 ml-2 rounded-full px-1 text-[10px] text-white', snap.alert_counts.critical ? 'bg-danger' : 'bg-warn')}>
                {snap.alert_counts.critical + snap.alert_counts.warning}
              </span>
            ))}
          </NavLink>
        )
      })}
      <button onClick={onMore} className="flex flex-col items-center gap-0.5 py-2 text-[11px] font-medium text-gray-500">
        <Menu className="h-4 w-4" />{' '}{_t('More')}
      </button>
    </nav>
  )
}

export function Layout() {
  const [drawer, setDrawer] = useState(false)
  const loc = useLocation()
  const connected = useStore((s) => s.connected)
  const everConnected = useStore((s) => s.everConnected)
  useEffect(() => setDrawer(false), [loc.pathname])
  return (
    <div className="min-h-screen bg-gray-50">
      <aside className="fixed inset-y-0 left-0 z-[950] hidden w-60 flex-col border-r border-gray-200 bg-surface lg:flex">
        <Brand />
        <div className="flex-1 overflow-y-auto">
          <SideNav />
        </div>
        <SimFooter />
      </aside>
      {_tx(drawer && (
        <div className="fixed inset-0 z-[1000] bg-black/50 lg:hidden" onClick={() => setDrawer(false)}>
          <aside className="flex h-full w-72 flex-col bg-surface shadow-xl" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between pr-2">
              <Brand />
              <button onClick={() => setDrawer(false)} className="rounded p-1.5 text-gray-500 hover:bg-gray-100" aria-label={_t('Close menu')}>
                <X className="h-5 w-5" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto">
              <SideNav onNavigate={() => setDrawer(false)} />
            </div>
            <SimFooter />
          </aside>
        </div>
      ))}
      <div className="lg:pl-60">
        <Topbar onMenu={() => setDrawer(true)} />
        {_tx(!connected && everConnected && (
          <div className="border-b border-red-200 bg-red-50 px-4 py-2 text-sm text-red-700">{_t('Connection to the farm server was lost. Values shown may be out of date. Reconnecting automatically…')}</div>
        ))}
        {PREVIEW && <PreviewBanner />}
        <main className="mx-auto max-w-[1600px] px-3 pt-4 pb-24 sm:px-5 lg:pb-8">
          <Outlet />
        </main>
      </div>
      <MobileTabs onMore={() => setDrawer(true)} />
      <DeviceDrawer />
      <ConfirmHost />
      <ToastHost />
    </div>
  )
}

function PreviewBanner() {
  const confirm = useStore((s) => s.confirm)
  const restored = useStore((s) => s.engineRestored)
  const startOver = async () => {
    if (!(await confirm({ title: 'Start over?', message: 'Your changes in this browser are deleted and the demo farm starts again from the beginning.', confirmLabel: 'Start over', tone: 'warning' }))) return
    await resetEngineFarm()
  }
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-violet-200 bg-violet-50 px-4 py-2 text-sm text-violet-700">
      <span className="min-w-0 flex-1">
        {_t(restored ? 'Live demo running in your browser. Your changes from last time were restored; they are saved in this browser only.' : 'Live demo running in your browser. Every button works; your changes are saved in this browser only.')}
      </span>
      <button onClick={startOver} className="shrink-0 rounded-md border border-violet-300 px-2 py-1 text-xs font-medium hover:bg-violet-100">
        {_t('Start over')}
      </button>
    </div>
  )
}

function Brand() {
  return (
    <Link to="/" className="flex h-14 items-center gap-2 px-4">
      <span className="flex h-8 w-8 items-center justify-center rounded-md bg-accent text-white">
        <Sprout className="h-5 w-5" />
      </span>
      <span className="leading-tight">
        <span className="block text-sm font-semibold text-gray-900">{_t('Smart Irrigation')}</span>
        <span className="block text-[11px] text-gray-500">{_t('Farm monitoring demo')}</span>
      </span>
    </Link>
  )
}

function SimFooter() {
  const snap = useSnap()
  return (
    <div className="border-t border-gray-200 p-3 text-xs text-gray-500">
      <div className="font-medium text-violet-700">{_t(snap.farm.is_demo ? 'Demo mode: simulated devices' : 'Simulated devices: {a} of {b}', { a: _v(snap.devices.filter((d) => d.source !== 'external').length), b: _v(snap.devices.length) })}</div>
      <div className="mt-0.5">{_t('Data source: {a}. Weather: {b}.', { a: _v(snap.sim.provider), b: _v(snap.sim.weather_provider) })}</div>
      <Link to="/admin" className="mt-1 inline-block text-water-700 hover:underline">
        {_t('Simulation controls →')}
      </Link>
    </div>
  )
}
