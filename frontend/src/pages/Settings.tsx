import clsx from 'clsx'
import { Copy, Eye, EyeOff, Pencil, Plug, Plus, RefreshCw, Trash2 } from 'lucide-react'
import { lazy, Suspense, useEffect, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { useHistory } from '../components/charts'
import { Bridges } from '../components/Bridges'
import { ZoneFormModal } from '../components/ZoneForm'
import { Badge, Button, Card, Details, Field, Input, Modal, PageHeader, Select, StatusDot } from '../components/ui'
import { ENGINE } from '../lib/engine'
import { ago, TYPE_LABEL } from '../lib/format'
import { api, ApiError } from '../lib/api'
import { fmtDateTime } from '../lib/format'
import { loadSession, runAction, switchFarm, useCan, useSnap, useStore, type Account } from '../lib/store'
import type { CropProfile, DeviceType, Health, Settings as SettingsT, Severity, Zone } from '../lib/types'
import { t as _t, tx as _tx, v as _v } from '../lib/i18n'

const LibeliumTab = lazy(() => import('./Libelium'))

const TABS = [
  { id: 'farm', label: 'Farm' },
  { id: 'thresholds', label: 'Crops & thresholds' },
  { id: 'monitoring', label: 'Monitoring' },
  { id: 'notifications', label: 'Notifications' },
  { id: 'users', label: 'Users & roles' },
  { id: 'integrations', label: 'Connect devices' },
  { id: 'libelium', label: 'Libelium Waspmote' },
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
    <>
    <Card title="Weather source" subtitle="Where weather, rain and evaporation (ET₀) come from" className="mb-4">
      {snap.weather.available || snap.farm.geo_origin ? (
        <div className="flex flex-wrap gap-2">
          {(['auto', 'simulated'] as const).map((v) => (
            <Button key={v} size="sm" variant={snap.settings.weather_source === v ? 'primary' : 'secondary'} disabled={!isAdmin} onClick={() => runAction(() => api.put('/api/settings', { weather_source: v }), { success: v === 'auto' ? 'Real forecast switched on' : 'Simulated weather switched on' })}>
              {_t(v === 'auto' ? 'Real forecast (Open-Meteo)' : 'Simulated weather')}
            </Button>
          ))}
        </div>
      ) : (
        <p className="text-sm text-gray-600">{_t('This farm has no map location, so its weather is simulated. Set the farm up on the map (Farm setup) to use the real forecast.')}</p>
      )}
      <p className="mt-2 text-xs text-gray-500">{_t('The real forecast comes from Open-Meteo (open-meteo.com), free for non-commercial use; commercial use needs their paid plan.')}</p>
    </Card>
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
    </>
  )
}

interface ChannelInfo {
  key: string
  title: string
  implemented: boolean
  enabled: boolean
  min_severity: Severity
  target: string
  config: Record<string, string>
  send_resolved: boolean
  fields: string[]
}

const CHANNEL_HELP: Record<string, string> = {
  telegram: 'Create a bot with @BotFather in Telegram and paste its token. Recipients are chat ids: send your bot a message, then get your id from @userinfobot (group ids start with -100).',
  email: 'Any SMTP server. Gmail: smtp.gmail.com, port 587, STARTTLS, your address and an app password (Google account → Security → App passwords). Recipients: email addresses separated by commas.',
  sms: 'Sent through Twilio (twilio.com): account SID, auth token and the Twilio number to send from. Recipients: phone numbers in international form (+30…). SMS costs money per message, so it is set to critical alerts only.',
  webhook: 'Each alert is POSTed as JSON to this address. With a secret, the body is signed (HMAC-SHA256 in the X-Signature-SHA256 header).',
}
const FIELD_LABEL: Record<string, string> = {
  bot_token: 'Bot token',
  smtp_host: 'SMTP server',
  smtp_port: 'Port',
  security: 'Security',
  username: 'User name',
  password: 'Password',
  sender: 'From address',
  account_sid: 'Account SID',
  auth_token: 'Auth token',
  from_number: 'Send from (number)',
  secret: 'Signing secret (optional)',
}
const SECRET = new Set(['bot_token', 'password', 'auth_token', 'secret'])

interface Delivery {
  id: string
  ts: number
  channel: string
  subject: string
  target: string
  status: 'queued' | 'sent' | 'retrying' | 'failed' | 'skipped'
  detail: string
}

function Notifications() {
  const isAdmin = useCan('admin')
  const snap = useSnap()
  const { data } = useHistory<{ channels: ChannelInfo[]; deliveries: Delivery[]; browser: boolean }>('/api/settings', 5000)
  const [edits, setEdits] = useState<Record<string, ChannelInfo>>({})
  const [url, setUrl] = useState<string | null>(null)
  const save = async (c: ChannelInfo) => {
    const ok = await runAction(() => api.put('/api/settings', { notification_channels: { [c.key]: { enabled: c.enabled, min_severity: c.min_severity, target: c.target, config: c.config, send_resolved: c.send_resolved } } }), { success: `${c.title} saved` })
    if (ok) setEdits((e) => { const n = { ...e }; delete n[c.key]; return n })
  }
  const test = (key: string) => runAction(() => api.post(`/api/notifications/test/${key}`, {}), { success: 'Test message sent', failure: 'The test message was not sent' })
  return (
    <div className="space-y-4">
      {data?.browser && (
        <p className="rounded-md border border-orange-200 bg-orange-50 p-3 text-sm text-orange-900">{_t('This copy runs only in your browser, so it cannot send messages. Alerts are still shown in the app. Telegram, email and SMS work with the server version.')}</p>
      )}
      <Card title="Notification channels" subtitle="Where alerts are sent besides the app">
        {_tx(!isAdmin && <ReadOnlyNote role="administrator" />)}
        <Field label="Address of this app (for links in messages)" hint="e.g. https://farm.example.com" className="mb-3 max-w-md">
          <div className="flex gap-2">
            <Input value={url ?? snap.settings.public_url ?? ''} disabled={!isAdmin} onChange={(e) => setUrl(e.target.value)} placeholder="https://" />
            {isAdmin && url !== null && (
              <Button size="sm" onClick={async () => { if (await runAction(() => api.put('/api/settings', { public_url: url.trim() }), { success: 'Saved' })) setUrl(null) }}>
                {_t('Save')}
              </Button>
            )}
          </div>
        </Field>
        <div className="space-y-3">
          {(data?.channels ?? []).map((orig) => {
            const c = edits[orig.key] ?? orig
            const set = (p: Partial<ChannelInfo>) => setEdits({ ...edits, [orig.key]: { ...c, ...p } })
            const setCfg = (k: string, v: string) => set({ config: { ...c.config, [k]: v } })
            return (
              <div key={c.key} className="rounded-md border border-gray-200 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-sm font-medium">{_tx(c.title)}</div>
                  <Badge tone={c.enabled ? 'green' : 'gray'}>{_t(c.enabled ? 'On' : 'Off')}</Badge>
                </div>
                {CHANNEL_HELP[c.key] && <p className="mt-1 text-xs text-gray-600">{_t(CHANNEL_HELP[c.key])}</p>}
                <div className="mt-2 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
                  <label className="flex items-center gap-1.5 text-sm sm:col-span-2 lg:col-span-4">
                    <input type="checkbox" className="accent-brand-700" checked={c.enabled} disabled={!isAdmin} onChange={(e) => set({ enabled: e.target.checked })} /> {_t('Enabled')}
                  </label>
                  <Field label="Send alerts from">
                    <Select value={c.min_severity} disabled={!isAdmin} onChange={(e) => set({ min_severity: e.target.value as Severity })}>
                      <option value="info">{_t('Information and above')}</option>
                      <option value="warning">{_t('Warnings and above')}</option>
                      <option value="critical">{_t('Critical only')}</option>
                    </Select>
                  </Field>
                  {c.key !== 'in_app' && (
                    <Field label={c.key === 'email' ? 'Recipients' : c.key === 'webhook' ? 'Endpoint URL' : c.key === 'telegram' ? 'Chat ids' : 'Phone numbers'} className="lg:col-span-3">
                      <Input value={c.target} disabled={!isAdmin} onChange={(e) => set({ target: e.target.value })} placeholder={c.key === 'email' ? 'name@example.com' : c.key === 'telegram' ? '123456789' : c.key === 'sms' ? '+30…' : 'https://'} />
                    </Field>
                  )}
                  {(c.fields ?? []).map((f) =>
                    f === 'security' ? (
                      <Field key={f} label={FIELD_LABEL[f]}>
                        <Select value={c.config?.[f] || 'starttls'} disabled={!isAdmin} onChange={(e) => setCfg(f, e.target.value)}>
                          <option value="starttls">STARTTLS</option>
                          <option value="ssl">SSL/TLS</option>
                          <option value="none">{_t('none')}</option>
                        </Select>
                      </Field>
                    ) : (
                      <Field key={f} label={FIELD_LABEL[f] ?? f}>
                        <Input type={SECRET.has(f) ? 'password' : 'text'} autoComplete="off" value={c.config?.[f] ?? ''} disabled={!isAdmin} onChange={(e) => setCfg(f, e.target.value)} />
                      </Field>
                    ),
                  )}
                  {c.key !== 'in_app' && (
                    <label className="flex items-center gap-1.5 text-sm sm:col-span-2">
                      <input type="checkbox" className="accent-brand-700" checked={c.send_resolved} disabled={!isAdmin} onChange={(e) => set({ send_resolved: e.target.checked })} /> {_t('Also send when an alert is resolved')}
                    </label>
                  )}
                </div>
                {isAdmin && (
                  <div className="mt-2 flex flex-wrap gap-2">
                    <Button size="sm" variant="primary" onClick={() => save(c)} disabled={!edits[orig.key]}>
                      {_t('Save')}
                    </Button>
                    {c.key !== 'in_app' && (
                      <Button size="sm" onClick={() => test(c.key)} disabled={!!edits[orig.key] || data?.browser}>
                        {_t('Send test')}
                      </Button>
                    )}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </Card>
      <Card title="Recently sent" bodyClass="p-0">
        {(data?.deliveries ?? []).length === 0 ? (
          <p className="p-4 text-sm text-gray-500">{_t('Nothing sent yet.')}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[640px] text-sm">
              <thead className="bg-gray-50 text-left text-xs font-medium text-gray-500">
                <tr>
                  <th className="px-4 py-2">{_t('Time')}</th>
                  <th className="px-3 py-2">{_t('Channel')}</th>
                  <th className="px-3 py-2">{_t('Message')}</th>
                  <th className="px-3 py-2">{_t('Result')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {data!.deliveries.map((d) => (
                  <tr key={d.id}>
                    <td className="num px-4 py-1.5 text-xs text-gray-600">{new Date(d.ts * 1000).toLocaleString()}</td>
                    <td className="px-3 py-1.5">{d.channel}</td>
                    <td className="px-3 py-1.5 text-xs">{d.subject}</td>
                    <td className="px-3 py-1.5 text-xs">
                      <Badge tone={d.status === 'sent' ? 'green' : d.status === 'failed' ? 'red' : d.status === 'skipped' ? 'gray' : 'blue'}>{_t(`delivery ${d.status}`)}</Badge>
                      {d.detail && <span className="ml-1 text-gray-600">{d.detail}</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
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

interface AccountsInfo {
  accounts: Account[]
  farms: { id: string; name: string }[]
  roles: string[]
}

function Accounts() {
  const session = useStore((x) => x.session)
  const can = useCan('admin')
  const accountsOn = session?.mode === 'accounts'
  const isAdmin = accountsOn ? !!session?.account?.is_admin : can
  const { data, error } = useHistory<AccountsInfo>(isAdmin ? '/api/accounts' : null, 5000)
  const [editing, setEditing] = useState<Account | 'new' | null>(null)
  const confirm = useStore((x) => x.confirm)
  if (!accountsOn) {
    return (
      <Card title="User accounts" subtitle="Give everyone their own sign-in and role">
        <p className="text-sm text-gray-700">{_t('Right now anyone who opens this server can pick any demo user. Create the first administrator account to switch on accounts: from then on, everyone signs in with their own username and password, and each account has its own role on each farm.')}</p>
        {isAdmin ? <FirstAdmin /> : <p className="mt-2 text-sm text-gray-500">{_t('An administrator can switch on accounts.')}</p>}
      </Card>
    )
  }
  if (!isAdmin) {
    return (
      <Card title="Your account">
        <p className="text-sm">
          {session?.account?.name} ({session?.account?.username})
        </p>
        <p className="mt-1 text-xs text-gray-500">{_t('Only an installation administrator can manage accounts.')}</p>
      </Card>
    )
  }
  const farmName = (id: string) => (id === '*' ? _t('all farms') : data?.farms.find((f) => f.id === id)?.name ?? id)
  return (
    <Card title="User accounts" subtitle="Everyone signs in with their own username and password" actions={<Button size="sm" variant="primary" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setEditing('new')}>{_t('Add account')}</Button>} bodyClass="p-0">
      {error && <p className="p-4 text-sm text-red-600">{error}</p>}
      <div className="overflow-x-auto">
        <table className="w-full min-w-[640px] text-sm">
          <thead className="bg-gray-50 text-left text-xs font-medium text-gray-500">
            <tr>
              <th className="px-4 py-2">{_t('Account')}</th>
              <th className="px-3 py-2">{_t('Access')}</th>
              <th className="px-3 py-2">{_t('Last sign-in')}</th>
              <th className="px-3 py-2" />
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {(data?.accounts ?? []).map((a) => (
              <tr key={a.id} className={clsx(a.disabled && 'opacity-60')}>
                <td className="px-4 py-2">
                  <div className="font-medium">{a.name}</div>
                  <div className="text-xs text-gray-500">
                    {a.username}
                    {a.email && ` · ${a.email}`}
                  </div>
                </td>
                <td className="px-3 py-2">
                  {a.is_admin ? (
                    <Badge tone="purple">{_t('installation administrator')}</Badge>
                  ) : Object.keys(a.access).length ? (
                    <div className="flex flex-wrap gap-1">
                      {Object.entries(a.access).map(([f, r]) => (
                        <Badge key={f}>
                          {_tx(farmName(f))}: {_t(r)}
                        </Badge>
                      ))}
                    </div>
                  ) : (
                    <span className="text-xs text-gray-500">{_t('no farms')}</span>
                  )}
                  {a.disabled && <Badge tone="red" className="ml-1">{_t('disabled')}</Badge>}
                </td>
                <td className="px-3 py-2 text-xs text-gray-600">{a.last_login ? fmtDateTime(a.last_login) : _t('never')}</td>
                <td className="px-3 py-2 text-right">
                  <Button size="sm" onClick={() => setEditing(a)}>
                    {_t('Edit')}
                  </Button>
                  {a.id !== session?.account?.id && (
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={_t('Delete')}
                      icon={<Trash2 className="h-3.5 w-3.5" />}
                      onClick={async () => {
                        if (await confirm({ title: `Delete ${a.username}?`, message: 'The account can no longer sign in. What it did stays in the audit log.', confirmLabel: 'Delete account', tone: 'danger' }))
                          await runAction(() => api.del(`/api/accounts/${a.id}`), { success: 'Account deleted' })
                      }}
                    />
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {editing && data && <AccountModal account={editing === 'new' ? null : editing} farms={data.farms} onClose={() => setEditing(null)} />}
    </Card>
  )
}

function FirstAdmin() {
  const [username, setUsername] = useState('')
  const [name, setName] = useState('')
  const [password, setPassword] = useState('')
  const [again, setAgain] = useState('')
  const create = async () => {
    const r = await runAction(() => api.post('/api/accounts', { username, name, password, is_admin: true }), { success: 'Accounts are on. You are signed in.', failure: 'The account could not be created' })
    if (r) await loadSession()
  }
  return (
    <div className="mt-3 grid gap-3 sm:grid-cols-2">
      <Field label="Username">
        <Input value={username} onChange={(e) => setUsername(e.target.value.toLowerCase())} autoComplete="username" maxLength={40} />
      </Field>
      <Field label="Full name">
        <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} />
      </Field>
      <Field label="Password (at least 8 characters)">
        <Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" />
      </Field>
      <Field label="Password again">
        <Input type="password" value={again} onChange={(e) => setAgain(e.target.value)} autoComplete="new-password" />
      </Field>
      <div className="sm:col-span-2">
        <Button variant="primary" onClick={create} disabled={username.length < 2 || password.length < 8 || password !== again}>
          {_t('Create administrator and switch on accounts')}
        </Button>
        {again && password !== again && <p className="mt-1 text-xs text-red-700">{_t('The two passwords are different.')}</p>}
      </div>
    </div>
  )
}

function AccountModal({ account, farms, onClose }: { account: Account | null; farms: { id: string; name: string }[]; onClose: () => void }) {
  const [username, setUsername] = useState(account?.username ?? '')
  const [name, setName] = useState(account?.name ?? '')
  const [email, setEmail] = useState(account?.email ?? '')
  const [password, setPassword] = useState('')
  const [isAdmin, setIsAdmin] = useState(account?.is_admin ?? false)
  const [disabled, setDisabled] = useState(account?.disabled ?? false)
  const [access, setAccess] = useState<Record<string, string>>(account?.access ?? { '*': 'viewer' })
  const roles = ['viewer', 'technician', 'manager', 'admin']
  const setRole = (fid: string, role: string) => {
    const next = { ...access }
    if (role) next[fid] = role
    else delete next[fid]
    setAccess(next)
  }
  const save = async () => {
    const ok = account
      ? await runAction(() => api.put(`/api/accounts/${account.id}`, { name, email, is_admin: isAdmin, disabled, access, ...(password ? { password } : {}) }), { success: 'Account saved', failure: 'The account could not be saved' })
      : await runAction(() => api.post('/api/accounts', { username, name, email, password, is_admin: isAdmin, access }), { success: 'Account created', failure: 'The account could not be created' })
    if (ok) onClose()
  }
  return (
    <Modal open wide onClose={onClose} title={account ? `Edit ${account.username}` : 'Add account'} footer={<><Button onClick={onClose}>{_t('Cancel')}</Button><Button variant="primary" onClick={save} disabled={(!account && (username.length < 2 || password.length < 8)) || (!!password && password.length < 8)}>{_t('Save')}</Button></>}>
      <div className="grid gap-3 sm:grid-cols-2">
        {!account && (
          <Field label="Username">
            <Input value={username} onChange={(e) => setUsername(e.target.value.toLowerCase())} maxLength={40} />
          </Field>
        )}
        <Field label="Full name">
          <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} />
        </Field>
        <Field label="Email (optional)">
          <Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} maxLength={120} />
        </Field>
        <Field label={account ? 'New password (leave empty to keep it)' : 'Password (at least 8 characters)'}>
          <Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" />
        </Field>
      </div>
      <label className="mt-3 flex items-start gap-2 text-sm">
        <input type="checkbox" checked={isAdmin} onChange={(e) => setIsAdmin(e.target.checked)} className="mt-0.5 accent-brand-700" />
        <span>
          {_t('Installation administrator')}
          <span className="block text-xs text-gray-500">{_t('Administrator on every farm; manages accounts and farms.')}</span>
        </span>
      </label>
      {!isAdmin && (
        <div className="mt-3">
          <div className="mb-1 text-xs font-medium text-gray-600">{_t('Role on each farm')}</div>
          <table className="w-full text-sm">
            <tbody className="divide-y divide-gray-100">
              {[{ id: '*', name: _t('All farms (also farms added later)') }, ...farms].map((f) => (
                <tr key={f.id}>
                  <td className="py-1.5 pr-2">{_tx(f.name)}</td>
                  <td className="py-1.5">
                    <Select value={access[f.id] ?? ''} onChange={(e) => setRole(f.id, e.target.value)} aria-label={_t('Role on {a}', { a: f.name })}>
                      <option value="">{_t(f.id === '*' ? 'none' : 'as for all farms')}</option>
                      {roles.map((r) => (
                        <option key={r} value={r}>
                          {_t(r)}
                        </option>
                      ))}
                    </Select>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {account && (
        <label className="mt-3 flex items-center gap-2 text-sm">
          <input type="checkbox" checked={disabled} onChange={(e) => setDisabled(e.target.checked)} className="accent-brand-700" />
          {_t('Disabled (cannot sign in)')}
        </label>
      )}
    </Modal>
  )
}

function Users() {
  const snap = useSnap()
  const session = useStore((x) => x.session)
  const roles = ['viewer', 'technician', 'manager', 'admin']
  const accountsOn = session?.mode === 'accounts'
  return (
    <div className="space-y-4">
      {session?.browser ? (
        <Card>
          <p className="text-sm text-gray-600">{_t('This copy runs only in your browser, so it has no sign-in. User accounts come with the server version.')}</p>
        </Card>
      ) : (
        <Accounts />
      )}
      {!accountsOn && (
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
      )}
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

interface IntegrationInfo {
  device_key: string
  endpoints: Record<string, string>
  real_devices: { id: string; name: string; type: DeviceType; connection: string; last_seen: number | null }[]
  commands: { id: string; device_id: string; action: string; created_at: number; status: string; requested_by: string; finished_at?: number }[]
}

function examples(base: string, key: string, sensorId: string, valveId: string) {
  const curl = `# Send a reading
curl -X POST ${base}/api/device-api/messages \\
  -H "X-Device-Key: ${key}" -H "Content-Type: application/json" \\
  -d '{"device_id": "${sensorId}", "readings": {"soil_moisture": 31.5}, "battery": 82}'

# The answer lists commands waiting for these devices:
# {"accepted": 1, "rejected": [], "commands": []}

# A valve reports its position; open/close commands come back in "commands"
curl -X POST ${base}/api/device-api/messages \\
  -H "X-Device-Key: ${key}" -H "Content-Type: application/json" \\
  -d '{"device_id": "${valveId}", "readings": {"position": "closed", "flow": 0}}'

# Confirm a command after carrying it out
curl -X POST ${base}/api/device-api/commands/COMMAND_ID/ack \\
  -H "X-Device-Key: ${key}" -H "Content-Type: application/json" \\
  -d '{"ok": true, "position": "open"}'`
  const python = `import time, requests

BASE = "${base}"
HEADERS = {"X-Device-Key": "${key}"}

def read_soil_moisture():
    return 31.5  # replace with your sensor reading (%)

def set_valve(open_it):
    pass  # switch your relay / solenoid here

valve_open = False
while True:
    msgs = [
        {"device_id": "${sensorId}", "readings": {"soil_moisture": read_soil_moisture()}},
        {"device_id": "${valveId}", "readings": {"position": "open" if valve_open else "closed"}},
    ]
    r = requests.post(f"{BASE}/api/device-api/messages", json={"messages": msgs}, headers=HEADERS, timeout=10)
    for cmd in r.json().get("commands", []):
        valve_open = cmd["action"] == "open"
        set_valve(valve_open)
        requests.post(f"{BASE}/api/device-api/commands/{cmd['id']}/ack", headers=HEADERS, timeout=10,
                      json={"ok": True, "position": "open" if valve_open else "closed"})
    time.sleep(60)`
  const esp32 = `// ESP32 (Arduino): soil moisture probe on GPIO34, valve relay on GPIO26.
// Libraries: WiFi, HTTPClient (built in), ArduinoJson 7.
#include <WiFi.h>
#include <HTTPClient.h>
#include <ArduinoJson.h>

const char* WIFI_SSID = "your-wifi";
const char* WIFI_PASS = "your-password";
const char* BASE = "${base}";
const char* KEY = "${key}";
const int SOIL_PIN = 34, RELAY_PIN = 26;
bool valveOpen = false;

float soilMoisture() {            // calibrate: dry and wet raw values of your probe
  int raw = analogRead(SOIL_PIN);
  return constrain(map(raw, 3200, 1300, 0, 100), 0, 100);
}

String post(const String& path, const String& body) {
  HTTPClient http;
  http.begin(String(BASE) + path);
  http.addHeader("Content-Type", "application/json");
  http.addHeader("X-Device-Key", KEY);
  int code = http.POST(body);
  String out = code > 0 ? http.getString() : "";
  http.end();
  return out;
}

void setup() {
  pinMode(RELAY_PIN, OUTPUT);
  WiFi.begin(WIFI_SSID, WIFI_PASS);
  while (WiFi.status() != WL_CONNECTED) delay(500);
}

void loop() {
  JsonDocument msg;
  JsonArray list = msg["messages"].to<JsonArray>();
  JsonObject s = list.add<JsonObject>();
  s["device_id"] = "${sensorId}";
  s["readings"]["soil_moisture"] = soilMoisture();
  JsonObject v = list.add<JsonObject>();
  v["device_id"] = "${valveId}";
  v["readings"]["position"] = valveOpen ? "open" : "closed";
  String body; serializeJson(msg, body);

  JsonDocument res;
  if (!deserializeJson(res, post("/api/device-api/messages", body))) {
    for (JsonObject cmd : res["commands"].as<JsonArray>()) {
      valveOpen = String((const char*)cmd["action"]) == "open";
      digitalWrite(RELAY_PIN, valveOpen ? HIGH : LOW);
      String ack = String("{\\"ok\\":true,\\"position\\":\\"") + (valveOpen ? "open" : "closed") + "\\"}";
      post(String("/api/device-api/commands/") + (const char*)cmd["id"] + "/ack", ack);
    }
  }
  delay(60000);  // report every minute
}`
  return { curl, python, esp32 }
}

function ConnectDevices() {
  const snap = useSnap()
  const isAdmin = useCan('admin')
  const confirm = useStore((s) => s.confirm)
  const toast = useStore((s) => s.toast)
  const { data } = useHistory<IntegrationInfo>(isAdmin ? '/api/integration' : null, 3000)
  const [show, setShow] = useState(false)
  const [lang, setLang] = useState<'curl' | 'python' | 'esp32'>('curl')
  const base = typeof window !== 'undefined' ? window.location.origin : ''
  const real = snap.devices.filter((d) => d.source === 'external')
  const sensorId = real.find((d) => d.type === 'soil_moisture_sensor')?.id ?? 'SM-01'
  const valveId = real.find((d) => d.type === 'valve')?.id ?? 'V-01'
  const key = data?.device_key ?? ''
  const ex = examples(base, show ? key : 'YOUR_DEVICE_KEY', sensorId, valveId)
  const copy = async (text: string, what: string) => {
    try {
      await navigator.clipboard.writeText(text)
      toast({ tone: 'success', title: _t('{a} copied', { a: _t(what) }) })
    } catch {
      toast({ tone: 'warning', title: 'Copy failed', message: 'Select the text and copy it by hand.' })
    }
  }
  const rotate = async () => {
    if (!(await confirm({ title: 'Create a new device key?', message: 'Devices that use the current key are refused until you update them with the new one.', confirmLabel: 'Create new key', tone: 'danger' }))) return
    await runAction(() => api.post('/api/integration/rotate-key', {}), { success: 'New device key created', failure: 'The key could not be replaced' })
  }
  return (
    <div className="space-y-4">
      {ENGINE && (
        <div className="rounded-md border border-orange-200 bg-orange-50 p-3 text-sm text-orange-900">
          <div className="font-medium">{_t('Real devices need the server version')}</div>
          <p className="mt-1">{_t('This copy of the app runs only in your browser, so devices on your farm cannot reach it. Install the server version (README → Run on a server) and open it from its own address; everything on this page then works as shown.')}</p>
        </div>
      )}
      <Card title="Connect real devices" subtitle="Any device that can send HTTPS requests: ESP32/Arduino, Raspberry Pi, PLC gateways, LoRaWAN network servers (via webhook)">
        <ol className="list-decimal space-y-1.5 pl-5 text-sm text-gray-700">
          <li>{_t('Place the device on the map and mark it as a real device (Map → Add device, or switch an existing one).')}</li>
          <li>{_t('The device sends its readings to the messages address with the farm’s device key, every minute or so.')}</li>
          <li>{_t('Valves also report their position. Open/close commands come back in the answer; the device carries them out and confirms them.')}</li>
        </ol>
        {isAdmin ? (
          <div className="mt-4 grid gap-3 lg:grid-cols-2">
            <Field label="Server address" group>
              <code className="block rounded-md bg-gray-50 px-2.5 py-1.5 text-xs break-all">{base}/api/device-api/messages</code>
            </Field>
            <Field label="Device key (keep it secret)" group>
              <div className="flex flex-wrap items-center gap-1.5">
                <code className="min-w-0 flex-1 rounded-md bg-gray-50 px-2.5 py-1.5 text-xs break-all">{key ? (show ? key : '•'.repeat(24)) : '…'}</code>
                <Button size="sm" variant="ghost" aria-label={_t(show ? 'Hide key' : 'Show key')} icon={show ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />} onClick={() => setShow(!show)} />
                <Button size="sm" variant="ghost" aria-label={_t('Copy key')} icon={<Copy className="h-3.5 w-3.5" />} onClick={() => copy(key, 'Device key')} disabled={!key} />
                <Button size="sm" variant="ghost" icon={<RefreshCw className="h-3.5 w-3.5" />} onClick={rotate}>
                  {_t('New key')}
                </Button>
              </div>
            </Field>
          </div>
        ) : (
          <p className="mt-3 rounded-md bg-gray-50 p-2 text-xs text-gray-600">{_t('The device key is shown to administrators only.')}</p>
        )}
      </Card>

      <Bridges />

      <Card title="Examples" subtitle={_t('Ready to use with your devices ({a}, {b}). The key is filled in when shown above.', { a: sensorId, b: valveId })} actions={<Button size="sm" icon={<Copy className="h-3.5 w-3.5" />} onClick={() => copy(ex[lang], 'Example')}>{_t('Copy')}</Button>}>
        <div className="mb-2 flex gap-1" role="tablist">
          {(['curl', 'python', 'esp32'] as const).map((l) => (
            <button key={l} role="tab" aria-selected={lang === l} onClick={() => setLang(l)} className={clsx('rounded-md px-2.5 py-1 text-xs font-medium', lang === l ? 'bg-accent text-white' : 'text-gray-600 hover:bg-gray-100')}>
              {l === 'curl' ? 'curl' : l === 'python' ? 'Python' : 'ESP32 (Arduino)'}
            </button>
          ))}
        </div>
        <pre className="max-h-[28rem] overflow-auto rounded-md bg-gray-900 p-3 text-[11px] leading-relaxed text-gray-100">{ex[lang]}</pre>
        <Details summary="Message format">
          <ul className="list-disc space-y-1 pl-5 text-xs text-gray-600">
            <li>{_t('device_id (required): the id shown on the map, e.g. {a}.', { a: sensorId })}</li>
            <li>{_t('readings: soil_moisture (%), temperature (°C), humidity (%), flow (L/min), pressure (bar), level (%) for tanks, position ("open"/"closed") and flow for valves, running/pressure/flow/temperature for pumps.')}</li>
            <li>{_t('Optional: battery (%), signal (dBm), error_codes, ts (unix seconds; the arrival time is used when it is missing or off by more than 10 minutes), seq (to drop repeated deliveries).')}</li>
            <li>{_t('Send one message, a list, or {"messages": [...]} with up to 500 at once. The key can also go in "Authorization: Bearer …".')}</li>
            <li>{_t('A device that stops reporting is marked offline after the time set in Settings → Monitoring (or 2.5× its reporting interval). A command not confirmed within 3 minutes raises an alert.')}</li>
          </ul>
        </Details>
      </Card>

      <Card title="Real devices" subtitle={_t('{a} on this farm', { a: _v(real.length) })} bodyClass="p-0">
        {real.length === 0 ? (
          <p className="p-4 text-sm text-gray-500">{_t('No real devices yet. Add one on the map with “Add device → Real device”, or switch an existing device.')}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[560px] text-sm">
              <thead className="bg-gray-50 text-left text-xs font-medium text-gray-500">
                <tr>
                  <th className="px-4 py-2">{_t('Device')}</th>
                  <th className="px-3 py-2">{_t('Type')}</th>
                  <th className="px-3 py-2">{_t('Connection')}</th>
                  <th className="px-3 py-2">{_t('Last data')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {real.map((d) => {
                  const c = d.runtime.connection
                  const h: Health = c === 'online' ? 'ok' : c === 'intermittent' ? 'warning' : c === 'offline' ? 'offline' : 'unknown'
                  return (
                    <tr key={d.id}>
                      <td className="px-4 py-2">
                        <code className="text-xs">{d.id}</code> {_tx(d.name)}
                      </td>
                      <td className="px-3 py-2">{TYPE_LABEL[d.type]}</td>
                      <td className="px-3 py-2">
                        <span className="inline-flex items-center gap-1.5">
                          <StatusDot status={h} />
                          {_t(c === 'unknown' ? 'waiting for first reading' : c)}
                        </span>
                      </td>
                      <td className="px-3 py-2 text-xs text-gray-600">{d.runtime.last_seen ? ago(d.runtime.last_seen, snap.sim.now) : '—'}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {isAdmin && (data?.commands.length ?? 0) > 0 && (
        <Card title="Recent commands to real devices" bodyClass="p-0">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[560px] text-sm">
              <thead className="bg-gray-50 text-left text-xs font-medium text-gray-500">
                <tr>
                  <th className="px-4 py-2">{_t('Time')}</th>
                  <th className="px-3 py-2">{_t('Device')}</th>
                  <th className="px-3 py-2">{_t('Action')}</th>
                  <th className="px-3 py-2">{_t('By')}</th>
                  <th className="px-3 py-2">{_t('Status')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {data!.commands.map((c) => (
                  <tr key={c.id}>
                    <td className="num px-4 py-1.5 text-xs text-gray-600">{fmtDateTime(c.created_at)}</td>
                    <td className="px-3 py-1.5">
                      <code className="text-xs">{c.device_id}</code>
                    </td>
                    <td className="px-3 py-1.5">{_t(c.action)}</td>
                    <td className="px-3 py-1.5">{c.requested_by}</td>
                    <td className="px-3 py-1.5">
                      <Badge tone={c.status === 'done' ? 'green' : c.status === 'failed' || c.status === 'expired' ? 'red' : c.status === 'superseded' ? 'gray' : 'blue'}>{_t(`command ${c.status}`)}</Badge>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
    </div>
  )
}

function MessageTester() {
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
      <ConnectDevices />
      <Card title="Data sources">
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="rounded-md border border-violet-200 bg-violet-50 p-3 text-sm">
            <div className="text-xs text-violet-700">{_t('Device data provider (active)')}</div>
            <div className="font-semibold">{_tx(data?.active_provider.name ?? '…')}</div>
            <div className="text-xs text-gray-600">{_t('Plays every device marked as simulated. Real devices report through the device API above.')}</div>
          </div>
          <div className="rounded-md border border-violet-200 bg-violet-50 p-3 text-sm">
            <div className="text-xs text-violet-700">{_t('Weather provider (active)')}</div>
            <div className="font-semibold">{_tx(data?.weather_provider.name ?? '…')}</div>
            <div className="text-xs text-gray-600">{_t('A real weather station or forecast service can replace it through the WeatherProvider interface.')}</div>
          </div>
        </div>
      </Card>
      <Card title="Other connection options (planned)" subtitle="Direct MQTT, Modbus and LoRaWAN adapters: interfaces are in place, not connected yet. Today, connect these through a gateway that calls the device API.">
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

function ManageFarms() {
  const snap = useSnap()
  const isAdmin = useCan('admin')
  const confirm = useStore((s) => s.confirm)
  const [names, setNames] = useState<Record<string, string>>({})
  const farms = snap.farms ?? []
  if (farms.length <= 1 && !isAdmin) return null
  const remove = async (id: string, name: string) => {
    if (!(await confirm({ title: `Delete ${name}?`, message: 'The farm, its devices, schedules, history and device key are deleted for good. Other farms are not affected.', confirmLabel: 'Delete farm', tone: 'danger' }))) return
    if (id === snap.farm_ref) switchFarm('')
    await runAction(() => api.del(`/api/farms/${id}`), { success: 'Farm deleted' })
  }
  return (
    <Card title="Farms" subtitle="Every farm of this installation keeps running in the background; switch between them with the farm name at the top" bodyClass="p-0">
      <ul className="divide-y divide-gray-100">
        {farms.map((f) => (
          <li key={f.id} className="flex flex-wrap items-center gap-2 px-4 py-2.5 text-sm">
            <div className="min-w-0 flex-1">
              {isAdmin ? (
                <Input value={names[f.id] ?? f.name} onChange={(e) => setNames({ ...names, [f.id]: e.target.value })} maxLength={80} className="max-w-xs" aria-label={_t('Farm name')} />
              ) : (
                <span className="font-medium">{_tx(f.name)}</span>
              )}
              <div className="mt-0.5 text-xs text-gray-500">
                {_t(f.is_demo ? 'Demo farm' : '{a} zones · {b} devices', { a: _v(f.zones), b: _v(f.devices) })}
                {f.default && ` · ${_t('opens first')}`}
                {f.id === snap.farm_ref && ` · ${_t('shown now')}`}
              </div>
            </div>
            {isAdmin && (
              <div className="flex flex-wrap gap-1.5">
                {names[f.id] !== undefined && names[f.id].trim() && names[f.id] !== f.name && (
                  <Button size="sm" variant="primary" onClick={async () => { if (await runAction(() => api.put(`/api/farms/${f.id}`, { name: names[f.id].trim() }), { success: 'Farm renamed' })) setNames({ ...names, [f.id]: undefined as unknown as string }) }}>
                    {_t('Save')}
                  </Button>
                )}
                {!f.default && (
                  <Button size="sm" onClick={() => runAction(() => api.put(`/api/farms/${f.id}`, { name: f.name, default: true }), { success: 'This farm opens first now' })}>
                    {_t('Open first')}
                  </Button>
                )}
                {f.id !== snap.farm_ref && (
                  <Button size="sm" onClick={() => switchFarm(f.default ? '' : f.id)}>
                    {_t('Show')}
                  </Button>
                )}
                {farms.length > 1 && (
                  <Button size="sm" variant="ghost" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => remove(f.id, f.name)}>
                    {_t('Delete')}
                  </Button>
                )}
              </div>
            )}
          </li>
        ))}
      </ul>
    </Card>
  )
}

function BackupsAndReport() {
  const snap = useSnap()
  const isAdmin = useCan('admin')
  const { data } = useHistory<{ backups: { name: string; size: number; created: number }[]; last_backup: number | null; keep: number; browser: boolean }>(isAdmin ? '/api/backups' : null, 30000)
  const st = snap.settings
  const [w, setW] = useState({ enabled: st.weekly_report_enabled, day: st.weekly_report_day, hour: st.weekly_report_hour, to: st.weekly_report_to })
  if (!isAdmin) return null
  const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']
  const farmQ = snap.farm_ref ? `?farm=${encodeURIComponent(snap.farm_ref)}` : ''
  return (
    <>
      <Card title="Backups" subtitle={data?.browser ? undefined : _t('A copy of this farm is made every day; the newest {a} are kept.', { a: _v(data?.keep ?? 14) })} className="mt-4">
        {data?.browser ? (
          <p className="text-sm text-gray-600">{_t('This copy runs in your browser and keeps the farm in the browser\'s storage. Daily backups are made by the server version.')}</p>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-3 text-sm">
              <span className="text-gray-600">{_t('Last backup: {a}', { a: data?.last_backup ? new Date(data.last_backup * 1000).toLocaleString() : _t('none yet') })}</span>
              <Button size="sm" onClick={() => runAction(() => api.post('/api/backups', {}), { success: 'Backup made' })}>
                {_t('Back up now')}
              </Button>
            </div>
            {(data?.backups.length ?? 0) > 0 && (
              <ul className="mt-2 divide-y divide-gray-100 rounded-md border border-gray-200 text-sm">
                {data!.backups.slice(0, 7).map((b) => (
                  <li key={b.name} className="flex items-center justify-between gap-2 px-3 py-1.5">
                    <span className="truncate">{new Date(b.created * 1000).toLocaleString()} · {Math.round(b.size / 1024).toLocaleString()} KB</span>
                    <a className="shrink-0 text-xs font-medium text-water-700 hover:underline" href={`/api/backups/${encodeURIComponent(b.name)}${farmQ}`} download={b.name}>
                      {_t('Download')}
                    </a>
                  </li>
                ))}
              </ul>
            )}
            <p className="mt-2 text-xs text-gray-500">{_t('To restore: stop the server, put the downloaded file in place of the farm\'s database (see docs/DEPLOY.md) and start it again.')}</p>
          </>
        )}
      </Card>
      <Card title="Weekly report by email" subtitle="The 7-day report with costs, as PDF and CSV, sent through the email channel" className="mt-4">
        <div className="grid gap-3 sm:grid-cols-4">
          <label className="flex items-center gap-2 text-sm sm:col-span-4">
            <input type="checkbox" className="accent-brand-700" checked={w.enabled} onChange={(e) => setW({ ...w, enabled: e.target.checked })} /> {_t('Send every week')}
          </label>
          <Field label="Day">
            <Select value={w.day} onChange={(e) => setW({ ...w, day: Number(e.target.value) })}>
              {days.map((d, i) => (
                <option key={d} value={i}>
                  {_t(d)}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Hour (farm time)">
            <Input type="number" min={0} max={23} value={w.hour} onChange={(e) => setW({ ...w, hour: Number(e.target.value) })} />
          </Field>
          <Field label="Recipients" hint="Empty: the email channel's recipients" className="sm:col-span-2">
            <Input value={w.to} onChange={(e) => setW({ ...w, to: e.target.value })} placeholder="name@example.com" />
          </Field>
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button variant="primary" onClick={() => runAction(() => api.put('/api/settings', { weekly_report_enabled: w.enabled, weekly_report_day: w.day, weekly_report_hour: w.hour, weekly_report_to: w.to }), { success: 'Weekly report saved' })}>
            {_t('Save')}
          </Button>
          <Button onClick={() => runAction(() => api.post('/api/reports/weekly/send', {}), { success: 'Weekly report sent', failure: 'The report was not sent' })} disabled={data?.browser}>
            {_t('Send one now')}
          </Button>
        </div>
      </Card>
    </>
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
  const [params] = useSearchParams()
  const [tab, setTab] = useState<Tab>(() => (TABS.some((t) => t.id === params.get('tab')) ? (params.get('tab') as Tab) : 'farm'))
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
      {tab === 'farm' && <ManageFarms />}
      {tab === 'farm' && <BackupsAndReport />}
      {_tx(tab === 'thresholds' && <Thresholds />)}
      {_tx(tab === 'monitoring' && <MonitoringSettings />)}
      {_tx(tab === 'notifications' && <Notifications />)}
      {_tx(tab === 'users' && <Users />)}
      {_tx(tab === 'integrations' && <MessageTester />)}
      {tab === 'libelium' && (
        <Suspense fallback={<p className="text-sm text-gray-500">…</p>}>
          <LibeliumTab />
        </Suspense>
      )}
      {_tx(tab === 'audit' && <Audit />)}
    </div>
  )
}
