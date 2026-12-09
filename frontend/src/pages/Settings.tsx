import clsx from 'clsx'
import { Pencil, Plug } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useHistory } from '../components/charts'
import { ZoneFormModal } from '../components/ZoneForm'
import { Badge, Button, Card, Field, Input, PageHeader, Select } from '../components/ui'
import { api, ApiError } from '../lib/api'
import { fmtDateTime } from '../lib/format'
import { runAction, useCan, useSnap } from '../lib/store'
import type { CropProfile, Settings as SettingsT, Severity, Zone } from '../lib/types'
import { t as _t, tx as _tx, v as _v } from '../lib/i18n'

const TABS = [
  { id: 'farm', label: 'Farm' },
  { id: 'thresholds', label: 'Crops & thresholds' },
  { id: 'monitoring', label: 'Monitoring' },
  { id: 'notifications', label: 'Notifications' },
  { id: 'users', label: 'Users & roles' },
  { id: 'integrations', label: 'Hardware integration' },
  { id: 'audit', label: 'Audit log' },
] as const
type Tab = (typeof TABS)[number]['id']

function ReadOnlyNote({ role }: { role: string }) {
  return <p className="mb-3 rounded-md bg-gray-50 p-2 text-xs text-gray-600">{_t('Read only. Changing these settings needs the {a} role (switch user in the top-right menu).', { a: _v(role) })}</p>
}

function FarmSettings() {
  const snap = useSnap()
  const isAdmin = useCan('admin')
  const [name, setName] = useState(snap.farm.name)
  const [tz, setTz] = useState(snap.farm.timezone)
  const zones = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.('timeZone') ?? ['UTC', 'Europe/Athens', 'Europe/London']
  return (
    <Card title="Farm" subtitle="Shown in the top bar and on reports. All times are shown in the farm's timezone.">
      {_tx(!isAdmin && <ReadOnlyNote role="administrator" />)}
      <div className="grid max-w-2xl gap-3 sm:grid-cols-2">
        <Field label="Farm name">
          <Input value={name} onChange={(e) => setName(e.target.value)} disabled={!isAdmin} maxLength={80} />
        </Field>
        <Field label="Timezone">
          <Select value={tz} onChange={(e) => setTz(e.target.value)} disabled={!isAdmin}>
            {!zones.includes(tz) && <option value={tz}>{tz}</option>}
            {zones.map((z) => (
              <option key={z} value={z}>
                {z}
              </option>
            ))}
          </Select>
        </Field>
      </div>
      {_tx(isAdmin && (
        <Button className="mt-3" variant="primary" onClick={() => runAction(() => api.put('/api/farm', { name, timezone: tz }), { success: 'Farm settings saved' })} disabled={!name.trim()}>
          {_t('Save')}
        </Button>
      ))}
      <div className="mt-4 rounded-md border border-gray-200 p-3 text-sm text-gray-600">
        <div className="font-medium text-gray-800">{_t('Map and location')}</div>
        {_t('The map is a schematic on a local grid of {w} × {h} m. No GPS coordinates are stored, because none were surveyed. When real coordinates become available, each device and zone can be given latitude/longitude and the map can switch to satellite tiles.', { w: snap.farm.width_m, h: snap.farm.height_m })}
      </div>
    </Card>
  )
}

function CropRow({ crop }: { crop: CropProfile }) {
  const canEdit = useCan('manager')
  const [c, setC] = useState(crop)
  useEffect(() => setC(crop), [crop])
  const dirty = JSON.stringify(c) !== JSON.stringify(crop)
  const ok = c.moisture_critical_low < c.moisture_low && c.moisture_low < c.moisture_target && c.moisture_target < c.moisture_high && c.moisture_critical_low >= 0 && c.moisture_high <= 100
  const field = (k: 'moisture_critical_low' | 'moisture_low' | 'moisture_target' | 'moisture_high' | 'daily_water_target_l_per_ha') => (
    <td className="px-2 py-1.5">
      <Input type="number" className="w-20 text-right" value={c[k]} disabled={!canEdit} onChange={(e) => setC({ ...c, [k]: Number(e.target.value) })} aria-label={_tx(`${crop.name} ${k}`)} />
    </td>
  )
  return (
    <tr className={clsx(!ok && 'bg-red-50')}>
      <td className="px-4 py-1.5 font-medium">{_tx(crop.name)}</td>
      {field('moisture_critical_low')}
      {field('moisture_low')}
      {field('moisture_target')}
      {field('moisture_high')}
      {field('daily_water_target_l_per_ha')}
      <td className="px-2 py-1.5 text-right">
        {_tx(canEdit && dirty && (
          <Button size="sm" variant="primary" disabled={!ok} onClick={() => runAction(() => api.put(`/api/crops/${crop.id}`, c), { success: `${crop.name} thresholds saved` })}>
            {_t('Save')}
          </Button>
        ))}
      </td>
    </tr>
  )
}

function Thresholds() {
  const snap = useSnap()
  const canEdit = useCan('manager')
  const [editing, setEditing] = useState<Zone | null>(null)
  return (
    <div className="space-y-4">
      <Card title="Crop profiles" subtitle="Default soil moisture thresholds (%) for each crop. Zones use these unless they have their own values." bodyClass="p-0">
        {_tx(!canEdit && (
          <div className="px-4 pt-3">
            <ReadOnlyNote role="manager" />
          </div>
        ))}
        <div className="overflow-x-auto">
          <table className="w-full min-w-[720px] text-sm">
            <thead className="bg-gray-50 text-left text-xs font-medium text-gray-500">
              <tr>
                <th className="px-4 py-2">{_t('Crop')}</th>
                <th className="px-2 py-2">{_t('Critical below')}</th>
                <th className="px-2 py-2">{_t('Dry below')}</th>
                <th className="px-2 py-2">{_t('Target')}</th>
                <th className="px-2 py-2">{_t('Too wet above')}</th>
                <th className="px-2 py-2">{_t('L per ha per day')}</th>
                <th />
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {snap.crops.map((c) => (
                <CropRow key={c.id} crop={c} />
              ))}
            </tbody>
          </table>
        </div>
        <p className="px-4 py-2 text-xs text-gray-500">{_t('Demo defaults (crop “Other / mixed”): dry below 30%, target in between, too wet above 65%, critical below 20%.')}</p>
      </Card>
      <Card title="Zone thresholds" subtitle="Effective values per zone. Custom values override the crop profile." bodyClass="p-0">
        <table className="w-full text-sm">
          <thead className="bg-gray-50 text-left text-xs font-medium text-gray-500">
            <tr>
              <th className="px-4 py-2">{_t('Zone')}</th>
              <th className="px-2 py-2">{_t('Crop')}</th>
              <th className="px-2 py-2">{_t('Thresholds (critical / dry / target / wet)')}</th>
              <th className="px-2 py-2">{_t('Source')}</th>
              <th />
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {snap.zones.map((z) => {
              const t = z.thresholds_effective
              const custom = Object.values(z.thresholds).some((v) => v !== null && v !== undefined)
              return (
                <tr key={z.id}>
                  <td className="px-4 py-2 font-medium">{_tx(z.name)}</td>
                  <td className="px-2 py-2">{_tx(z.crop_name)}</td>
                  <td className="num px-2 py-2">
                    {t.moisture_critical_low} / {t.moisture_low} / {t.moisture_target} / {t.moisture_high}%
                  </td>
                  <td className="px-2 py-2">{_tx(custom ? <Badge tone="blue">{_t('Custom')}</Badge> : <Badge>{_t('Crop default')}</Badge>)}</td>
                  <td className="px-2 py-2 text-right">
                    {_tx(canEdit && (
                      <Button size="sm" variant="ghost" icon={<Pencil className="h-3.5 w-3.5" />} onClick={() => setEditing(z)}>
                        {_t('Edit')}
                      </Button>
                    ))}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </Card>
      {editing && <ZoneFormModal open zone={editing} onClose={() => setEditing(null)} />}
    </div>
  )
}

const MON_FIELDS: { key: keyof SettingsT; label: string; hint: string; step?: number }[] = [
  { key: 'offline_after_min', label: 'Offline after (minutes)', hint: 'A device that sends nothing for this long is marked offline.' },
  { key: 'low_battery_warning', label: 'Low battery warning (%)', hint: 'Below this, a warning is raised.' },
  { key: 'low_battery_critical', label: 'Low battery critical (%)', hint: 'Below this, the alert becomes critical.' },
  { key: 'leak_threshold_lpm', label: 'Leak threshold (L/min)', hint: 'Water leaving the pump that no valve accounts for.' },
  { key: 'consumption_alert_factor', label: 'High consumption factor', hint: 'Alert when a zone uses more than this × its daily target.', step: 0.1 },
  { key: 'alert_resolve_delay_min', label: 'Auto-resolve delay (minutes)', hint: 'How long readings must stay normal before an alert closes.' },
  { key: 'maintenance_notice_days', label: 'Maintenance notice (days)', hint: 'Remind this many days before maintenance is due.' },
]

function MonitoringSettings() {
  const snap = useSnap()
  const isAdmin = useCan('admin')
  const [s, setS] = useState(snap.settings)
  const save = () => {
    const body = Object.fromEntries(MON_FIELDS.map((f) => [f.key, s[f.key]]))
    runAction(() => api.put('/api/settings', body), { success: 'Monitoring settings saved' })
  }
  return (
    <Card title="Monitoring rules" subtitle="Thresholds used by the rule-based monitoring engine">
      {_tx(!isAdmin && <ReadOnlyNote role="administrator" />)}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {MON_FIELDS.map((f) => (
          <Field key={f.key} label={f.label} hint={f.hint}>
            <Input type="number" step={f.step ?? 1} min={0} value={s[f.key] as number} disabled={!isAdmin} onChange={(e) => setS({ ...s, [f.key]: Number(e.target.value) })} />
          </Field>
        ))}
      </div>
      {_tx(isAdmin && (
        <Button className="mt-3" variant="primary" onClick={save}>
          {_t('Save')}
        </Button>
      ))}
    </Card>
  )
}

interface ChannelInfo {
  key: string
  title: string
  implemented: boolean
  enabled: boolean
  min_severity: Severity
  target: string
}

function Notifications() {
  const isAdmin = useCan('admin')
  const { data } = useHistory<{ channels: ChannelInfo[] }>('/api/settings', 15000)
  const [edits, setEdits] = useState<Record<string, ChannelInfo>>({})
  const save = (c: ChannelInfo) =>
    runAction(() => api.put('/api/settings', { notification_channels: { [c.key]: { enabled: c.enabled, min_severity: c.min_severity, target: c.target } } }), { success: `${c.title.split(' (')[0]} saved` })
  return (
    <Card title="Notification channels" subtitle="Where alerts are delivered. Only in-app notifications are active in this demo; the others are prepared for future connection.">
      {_tx(!isAdmin && <ReadOnlyNote role="administrator" />)}
      <div className="space-y-3">
        {(data?.channels ?? []).map((orig) => {
          const c = edits[orig.key] ?? orig
          const set = (p: Partial<ChannelInfo>) => setEdits({ ...edits, [orig.key]: { ...c, ...p } })
          return (
            <div key={c.key} className="rounded-md border border-gray-200 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-sm font-medium">{_tx(c.title)}</div>
                {_tx(c.implemented ? <Badge tone="green">{_t('Active')}</Badge> : <Badge>{_t('Not connected')}</Badge>)}
              </div>
              <div className="mt-2 grid gap-2 sm:grid-cols-[auto_12rem_1fr_auto] sm:items-end">
                <label className="flex items-center gap-1.5 pb-2 text-sm">
                  <input type="checkbox" className="accent-brand-700" checked={c.enabled} disabled={!isAdmin} onChange={(e) => set({ enabled: e.target.checked })} />{' '}{_t('Enabled')}
                </label>
                <Field label="Send alerts from">
                  <Select value={c.min_severity} disabled={!isAdmin} onChange={(e) => set({ min_severity: e.target.value as Severity })}>
                    <option value="info">{_t('Information and above')}</option>
                    <option value="warning">{_t('Warnings and above')}</option>
                    <option value="critical">{_t('Critical only')}</option>
                  </Select>
                </Field>
                {_tx(c.key !== 'in_app' ? (
                  <Field label={c.key === 'email' ? 'Recipients' : c.key === 'webhook' ? 'Endpoint URL' : 'Device group'}>
                    <Input value={c.target} disabled={!isAdmin} onChange={(e) => set({ target: e.target.value })} placeholder={_tx(c.key === 'email' ? 'name@example.com' : '')} />
                  </Field>
                ) : (
                  <span />
                ))}
                {_tx(isAdmin && (
                  <Button size="sm" onClick={() => save(c)} disabled={!edits[orig.key]}>
                    {_t('Save')}
                  </Button>
                ))}
              </div>
              {_tx(!c.implemented && c.enabled && <p className="mt-1.5 text-xs text-orange-700">{_t('Enabled, but no delivery service is configured: messages are logged as “would send” only.')}</p>)}
            </div>
          )
        })}
      </div>
    </Card>
  )
}

const PERMISSIONS: [string, string[]][] = [
  ['View dashboards, map, alerts and reports', ['viewer', 'technician', 'manager', 'admin']],
  ['Generate and export reports', ['viewer', 'technician', 'manager', 'admin']],
  ['Open/close valves, start/stop/pause zones', ['technician', 'manager', 'admin']],
  ['Acknowledge and resolve alerts, record maintenance', ['technician', 'manager', 'admin']],
  ['Pause/resume schedules', ['technician', 'manager', 'admin']],
  ['Create/edit zones, schedules, crop thresholds; move devices', ['manager', 'admin']],
  ['Monitoring and notification settings, farm settings', ['admin']],
  ['Testing dashboard (simulation controls)', ['admin']],
]

function Users() {
  const snap = useSnap()
  const roles = ['viewer', 'technician', 'manager', 'admin']
  return (
    <div className="space-y-4">
      <Card title="Users" subtitle="Demo accounts. Switch between them from the user menu to try each role. There are no passwords in this demo." bodyClass="p-0">
        <table className="w-full text-sm">
          <tbody className="divide-y divide-gray-100">
            {snap.users.map((u) => (
              <tr key={u.id}>
                <td className="px-4 py-2 font-medium">{_tx(u.name)}</td>
                <td className="px-3 py-2 text-gray-600">{_tx(u.title)}</td>
                <td className="px-3 py-2">
                  <Badge tone={u.role === 'admin' ? 'purple' : u.role === 'manager' ? 'blue' : u.role === 'technician' ? 'green' : 'gray'}>{_t(u.role)}</Badge>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
      <Card title="What each role can do" bodyClass="p-0">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[560px] text-sm">
            <thead className="bg-gray-50 text-left text-xs font-medium text-gray-500">
              <tr>
                <th className="px-4 py-2">{_t('Permission')}</th>
                {roles.map((r) => (
                  <th key={r} className="px-3 py-2 text-center capitalize">
                    {_t(r)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {PERMISSIONS.map(([p, allowed]) => (
                <tr key={p}>
                  <td className="px-4 py-1.5">{_t(p)}</td>
                  {roles.map((r) => (
                    <td key={r} className="px-3 py-1.5 text-center">
                      {_tx(allowed.includes(r) ? <span className="text-brand-600">✓</span> : <span className="text-gray-500">—</span>)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  )
}

interface Integrations {
  active_provider: { name: string; mode: string }
  weather_provider: { name: string; mode: string }
  adapters: { kind: string; title: string; description: string; planned_for: string[]; status: string; note: string }[]
}

const SAMPLE = JSON.stringify({ device_id: 'SM-01', device_type: 'soil_moisture_sensor', ts: 0, readings: { soil_moisture: 31.5 }, battery: 78, signal: -70, seq: 1 }, null, 2)

function IntegrationsTab() {
  const snap = useSnap()
  const { data } = useHistory<Integrations>('/api/integrations', 60000)
  const [msg, setMsg] = useState(() => SAMPLE.replace('"ts": 0', `"ts": ${Math.round(snap.sim.now)}`))
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null)
  const validate = async () => {
    let body: unknown
    try {
      body = JSON.parse(msg)
    } catch {
      return setResult({ ok: false, text: 'Not valid JSON.' })
    }
    try {
      const r = await api.post<{ normalized: unknown }>('/api/ingest/validate', body)
      setResult({ ok: true, text: JSON.stringify(r.normalized, null, 2) })
    } catch (e) {
      setResult({ ok: false, text: e instanceof ApiError ? e.message : String(e) })
    }
  }
  return (
    <div className="space-y-4">
      <Card title="Data sources">
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="rounded-md border border-violet-200 bg-violet-50 p-3 text-sm">
            <div className="text-xs text-violet-700">{_t('Device data provider (active)')}</div>
            <div className="font-semibold">{_tx(data?.active_provider.name ?? '…')}</div>
            <div className="text-xs text-gray-600">{_t('All devices are simulated. Swap in HardwareProvider to connect real equipment; the rest of the platform does not change.')}</div>
          </div>
          <div className="rounded-md border border-violet-200 bg-violet-50 p-3 text-sm">
            <div className="text-xs text-violet-700">{_t('Weather provider (active)')}</div>
            <div className="font-semibold">{_tx(data?.weather_provider.name ?? '…')}</div>
            <div className="text-xs text-gray-600">{_t('A real weather station or forecast service can replace it through the WeatherProvider interface.')}</div>
          </div>
        </div>
      </Card>
      <Card title="Prepared hardware adapters" subtitle="Interfaces are in place; none is connected in this demo">
        <div className="grid gap-3 md:grid-cols-2">
          {(data?.adapters ?? []).map((a) => (
            <div key={a.kind} className="rounded-md border border-gray-200 p-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-sm font-medium">
                  <Plug className="h-4 w-4 text-gray-500" /> {_tx(a.title)}
                </div>
                <Badge>{_t('Not configured')}</Badge>
              </div>
              <p className="mt-1 text-xs text-gray-600">{_tx(a.description)}</p>
              <p className="mt-1 text-xs text-gray-500">{_t('For: {a}', { a: a.planned_for.map((x) => _t(x)).join(', ') })}</p>
            </div>
          ))}
        </div>
      </Card>
      <Card title="Device message tester" subtitle="Check that a message in the standard format would be accepted. Nothing is stored.">
        <div className="grid gap-3 lg:grid-cols-2">
          <div>
            <textarea value={msg} onChange={(e) => setMsg(e.target.value)} rows={12} spellCheck={false} className="w-full rounded-md border border-gray-300 p-2 font-mono text-xs focus:border-brand-500 focus:ring-2 focus:ring-brand-500/20 focus:outline-none" aria-label={_t('Device message JSON')} />
            <Button className="mt-2" onClick={validate}>
              {_t('Validate message')}
            </Button>
          </div>
          <div>
            {_tx(result ? (
              <div className={clsx('rounded-md border p-2', result.ok ? 'border-brand-200 bg-brand-50' : 'border-red-200 bg-red-50')}>
                <div className={clsx('mb-1 text-sm font-medium', result.ok ? 'text-brand-700' : 'text-red-700')}>{_tx(result.ok ? 'Valid. Normalised message:' : 'Rejected')}</div>
                <pre className="overflow-x-auto text-xs whitespace-pre-wrap">{result.text}</pre>
              </div>
            ) : (
              <p className="text-sm text-gray-500">{_t('Fields: device_id, device_type, ts (unix seconds), readings (metric → value), optional battery, signal, error_codes, seq. Unknown devices, wrong types and timestamps in the future are rejected; out-of-range values are flagged.')}</p>
            ))}
          </div>
        </div>
      </Card>
    </div>
  )
}

function Audit() {
  const can = useCan('manager')
  const { data, error } = useHistory<{ id: number; ts: number; user_id: string; action: string; target: string; ok: number; message: string }[]>(can ? '/api/audit?limit=200' : null, 5000)
  if (!can)
    return (
      <Card>
        <ReadOnlyNote role="manager" />
      </Card>
    )
  return (
    <Card title="Audit log" subtitle="Every command and configuration change, with who did it" bodyClass="p-0">
      {_tx(error && <p className="p-4 text-sm text-red-600">{error}</p>)}
      <div className="max-h-[70vh] overflow-auto">
        <table className="w-full min-w-[720px] text-sm">
          <thead className="sticky top-0 bg-gray-50 text-left text-xs font-medium text-gray-500">
            <tr>
              <th className="px-4 py-2">{_t('Time')}</th>
              <th className="px-3 py-2">{_t('By')}</th>
              <th className="px-3 py-2">{_t('Action')}</th>
              <th className="px-3 py-2">{_t('Target')}</th>
              <th className="px-3 py-2">{_t('Result')}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {(data ?? []).map((r) => (
              <tr key={r.id}>
                <td className="num px-4 py-1.5 text-xs text-gray-600">{fmtDateTime(r.ts)}</td>
                <td className="px-3 py-1.5">{r.user_id}</td>
                <td className="px-3 py-1.5">
                  <code className="text-xs">{r.action}</code>
                </td>
                <td className="px-3 py-1.5">{r.target}</td>
                <td className={clsx('px-3 py-1.5 text-xs', r.ok ? 'text-gray-600' : 'text-red-600')}>{_tx(r.message || (r.ok ? 'OK' : 'Failed'))}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  )
}

export default function Settings() {
  const [tab, setTab] = useState<Tab>('farm')
  return (
    <div className="space-y-4">
      <PageHeader title="Settings" description="Farm details, thresholds, monitoring rules, notifications, users and integrations. Settings are saved in the database and survive restarts and simulation resets." />
      <div className="-mx-1 flex gap-1 overflow-x-auto px-1 pb-1" role="tablist">
        {TABS.map((t) => (
          <button key={t.id} role="tab" aria-selected={tab === t.id} onClick={() => setTab(t.id)} className={clsx('shrink-0 rounded-md px-3 py-1.5 text-sm font-medium', tab === t.id ? 'bg-accent text-white' : 'text-gray-600 hover:bg-gray-100')}>
            {_tx(t.label)}
          </button>
        ))}
      </div>
      {_tx(tab === 'farm' && <FarmSettings />)}
      {_tx(tab === 'thresholds' && <Thresholds />)}
      {_tx(tab === 'monitoring' && <MonitoringSettings />)}
      {_tx(tab === 'notifications' && <Notifications />)}
      {_tx(tab === 'users' && <Users />)}
      {_tx(tab === 'integrations' && <IntegrationsTab />)}
      {_tx(tab === 'audit' && <Audit />)}
    </div>
  )
}
