import clsx from 'clsx'
import { FastForward, FlaskConical, MapPinned, Pause, Play, RotateCcw, ShieldAlert, Trash2, Wrench, X } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { useHistory } from '../components/charts'
import { ValveButtons } from '../components/controls'
import { AlertItem, EventFeed } from '../components/feed'
import { Badge, Button, Card, Field, Input, PageHeader, Segmented, Select, SeverityIcon } from '../components/ui'
import { api } from '../lib/api'
import { deviceReading, fmtClock, num } from '../lib/format'
import { runAction, useCan, useSnap, useStore } from '../lib/store'
import type { Device, Severity } from '../lib/types'
import { t as _t, tx as _tx, v as _v } from '../lib/i18n'

interface Catalog {
  scenarios: { id: string; title: string; description: string }[]
  alert_tests: { id: string; title: string; severity: Severity }[]
  speeds: number[]
  weather_presets: string[]
}

interface Truth {
  zones: Record<string, { moisture: number; soil_temp: number; blockage: boolean }>
  pressure: Record<string, number>
  tank_pct: number | null
  refilling: boolean
  system_faults: Record<string, Record<string, unknown>>
  device_faults: Record<string, Record<string, Record<string, unknown>>>
  overrides: Record<string, number>
  valve_positions: Record<string, string>
}

const SENSOR_FAULTS: [string, string][] = [
  ['disconnected', 'Disconnect'],
  ['frozen', 'Frozen value'],
  ['incorrect', 'Wrong reading (offset)'],
  ['malfunction', 'Malfunction (invalid data)'],
  ['intermittent', 'Unstable connection'],
  ['low_battery', 'Low battery'],
]
const VALVE_FAULTS: [string, string][] = [
  ['stuck_open', 'Stuck open'],
  ['stuck_closed', 'Stuck closed'],
  ['no_response', 'Does not respond'],
  ['comm_loss', 'Lost communication'],
  ['unexpected_flow', 'Leaks when closed'],
  ['high_flow', 'Abnormally high flow'],
]
const FAULT_LABEL: Record<string, string> = Object.fromEntries([
  ...SENSOR_FAULTS,
  ...VALVE_FAULTS,
  ['pump_failure', 'Pump failure'],
  ['overheating', 'Pump overheating'],
  ['offline', 'Offline'],
  ['leak', 'Pipe leak'],
  ['low_pressure', 'Low pressure'],
  ['high_pressure', 'High pressure'],
  ['low_tank', 'Low tank'],
  ['pipe_blockage', 'Pipe blockage'],
])
const PRESET_LABEL: Record<string, string> = {
  normal: 'Normal',
  light_rain: 'Light rain now',
  heavy_rain: 'Heavy rain now',
  stop_rain: 'Stop rain',
  drought: 'Drought',
  heat: 'Heatwave',
  cold: 'Cold',
  high_humidity: 'High humidity',
  strong_wind: 'Strong wind',
  rain_forecast: 'Rain in forecast',
  clear_forecast: 'Dry forecast',
  change_forecast: 'Shuffle forecast',
}

const post = (url: string, body: unknown = {}, success?: string) => runAction(() => api.post<{ message: string }>(url, body), { success: success ?? 'Done' })

function Section({ title, subtitle, children, actions, className }: { title: string; subtitle?: string; children: ReactNode; actions?: ReactNode; className?: string }) {
  return (
    <Card title={title} subtitle={subtitle} actions={actions} className={className}>
      {children}
    </Card>
  )
}

function SimControls({ speeds }: { speeds: number[] }) {
  const snap = useSnap()
  const confirm = useStore((s) => s.confirm)
  const sim = snap.sim
  const reset = async () => {
    if (!(await confirm({ title: 'Reset the simulation?', message: 'All simulated faults are cleared, valves close, soil moisture returns to normal and open alerts are closed. Zones, schedules, settings, users and history are kept.', confirmLabel: 'Reset simulation', tone: 'warning' }))) return
    await post('/api/admin/sim', { action: 'reset' }, 'Simulation reset')
  }
  return (
    <Section title="Simulation controls" subtitle="The clock that drives every simulated device, schedule and alert">
      <div className="flex flex-wrap items-center gap-3">
        <div className="num rounded-md bg-gray-50 px-3 py-1.5 text-sm">
          <div className="text-xs text-gray-500">{_t('Simulation time')}</div>
          <div className="font-semibold">{fmtClock(sim.now)}</div>
        </div>
        <Badge tone={sim.running ? 'green' : 'orange'}>{_tx(sim.running ? `Running at ${sim.speed}×` : 'Paused')}</Badge>
        {_tx(sim.running ? (
          <Button icon={<Pause className="h-4 w-4" />} onClick={() => post('/api/admin/sim', { action: 'pause' }, 'Simulation paused')}>
            {_t('Pause')}
          </Button>
        ) : (
          <Button variant="primary" icon={<Play className="h-4 w-4" />} onClick={() => post('/api/admin/sim', { action: 'start' }, 'Simulation running')}>
            {_t('Start')}
          </Button>
        ))}
      </div>
      <div className="mt-4 grid gap-4 sm:grid-cols-2">
        <Field group label="Speed (simulated seconds per real second)">
          <Segmented size="sm" value={String(sim.speed)} onChange={(v) => post('/api/admin/sim', { action: 'speed', speed: Number(v) }, `Speed ${v}×`)} options={speeds.map((s) => ({ value: String(s), label: s >= 3600 ? `${s / 3600}h/s` : s >= 60 ? `${s / 60}m/s` : `${s}×` }))} />
        </Field>
        <Field group label="Jump forward">
          <div className="flex flex-wrap gap-1.5">
            {[
              [15, '+15 min'],
              [60, '+1 h'],
              [360, '+6 h'],
              [1440, '+1 day'],
            ].map(([m, l]) => (
              <Button key={m} size="sm" icon={<FastForward className="h-3.5 w-3.5" />} onClick={() => post('/api/admin/sim', { action: 'advance', minutes: m }, `Advanced ${l}`)}>
                {l}
              </Button>
            ))}
          </div>
        </Field>
      </div>
      <div className="mt-4 flex flex-wrap gap-2 border-t border-gray-100 pt-3">
        <Button variant="warning" icon={<RotateCcw className="h-4 w-4" />} onClick={reset}>
          {_t('Reset simulation')}
        </Button>
        <Button icon={<Wrench className="h-4 w-4" />} onClick={() => post('/api/admin/faults/reset', {}, 'All faults cleared')}>
          {_t('Clear all faults')}
        </Button>
        <Button onClick={() => post('/api/admin/alert-tests/sensor_reconnected', {}, 'All devices reconnected')}>{_t('Reconnect all devices')}</Button>
      </div>
    </Section>
  )
}

function Scenarios({ list }: { list: Catalog['scenarios'] }) {
  const confirm = useStore((s) => s.confirm)
  const apply = async (s: Catalog['scenarios'][number]) => {
    if (!(await confirm({ title: `Load scenario: ${s.title}?`, message: `${s.description} The simulation is reset first; configuration and history are kept.`, confirmLabel: 'Load scenario' }))) return
    await post(`/api/admin/scenarios/${s.id}`, {}, `Scenario loaded: ${s.title}`)
  }
  return (
    <Section title="Scenario presets" subtitle="Put the whole farm into a known situation in one click">
      <div className="grid gap-2 sm:grid-cols-2 2xl:grid-cols-3">
        {list.map((s) => (
          <button key={s.id} onClick={() => apply(s)} className="rounded-md border border-gray-200 p-2.5 text-left hover:border-brand-500 hover:bg-brand-50/40">
            <div className="text-sm font-medium text-gray-900">{_tx(s.title)}</div>
            <div className="mt-0.5 line-clamp-3 text-xs text-gray-500">{_tx(s.description)}</div>
          </button>
        ))}
      </div>
    </Section>
  )
}

function AlertTests({ list }: { list: Catalog['alert_tests'] }) {
  const groups: Severity[] = ['critical', 'warning', 'info']
  return (
    <Section title="Alert tests" subtitle="Each button creates the physical condition in the simulator; the alert comes from the normal monitoring rules, not a shortcut">
      <div className="space-y-3">
        {groups.map((g) => (
          <div key={g}>
            <div className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-gray-500 capitalize">
              <SeverityIcon severity={g} className="h-3.5 w-3.5" /> {_tx(g === 'info' ? 'Information' : g)}
            </div>
            <div className="flex flex-wrap gap-1.5">
              {list
                .filter((t) => t.severity === g)
                .map((t) => (
                  <Button key={t.id} size="sm" variant={g === 'critical' ? 'danger' : 'secondary'} onClick={() => post(`/api/admin/alert-tests/${t.id}`, {}, t.title)}>
                    {_tx(t.title)}
                  </Button>
                ))}
            </div>
          </div>
        ))}
      </div>
    </Section>
  )
}

function SensorTesting() {
  const snap = useSnap()
  const sensors = snap.devices.filter((d) => d.source !== 'external' && ['soil_moisture_sensor', 'temperature_sensor', 'humidity_sensor', 'flow_meter', 'pressure_sensor'].includes(d.type))
  const [id, setId] = useState(sensors[0]?.id ?? '')
  const [value, setValue] = useState('')
  const [hold, setHold] = useState(false)
  const d = snap.devices.find((x) => x.id === id)
  if (!d) return null
  return (
    <Section title="Sensor testing" subtitle="Change what a sensor measures, its battery, connection, or make it fail">
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Sensor">
          <Select value={id} onChange={(e) => setId(e.target.value)}>
            {sensors.map((s) => (
              <option key={s.id} value={s.id}>
                {s.id} · {_tx(s.name.split(' — ')[1] ?? s.name)}
              </option>
            ))}
          </Select>
        </Field>
        <div className="rounded-md bg-gray-50 px-3 py-1.5 text-sm">
          <div className="text-xs text-gray-500">{_t('Currently reports')}</div>
          <div className="num font-semibold">{deviceReading(d)}</div>
          <div className="text-xs text-gray-500">{_tx(d.runtime.status_text)}</div>
        </div>
      </div>
      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        <Field group label={`Set value (${d.unit ?? ''})`} hint={d.type === 'soil_moisture_sensor' || d.type === 'temperature_sensor' ? 'Soil moisture and soil temperature change the zone itself, so other sensors follow.' : 'Holds the reading at this value.'}>
          <div className="flex gap-2">
            <Input type="number" value={value} onChange={(e) => setValue(e.target.value)} placeholder={d.runtime.value?.toFixed(1)} aria-label={_t('Sensor value')} />
            <Button onClick={() => value !== '' && post(`/api/admin/sensors/${id}`, { value: Number(value), hold }, `${id} value set`)} disabled={value === ''}>
              {_t('Apply')}
            </Button>
          </div>
          <label className="mt-1 flex items-center gap-1.5 text-xs text-gray-600">
            <input type="checkbox" className="accent-brand-700" checked={hold} onChange={(e) => setHold(e.target.checked)} />{' '}{_t('Keep it at this value')}
          </label>
        </Field>
        <div className="space-y-2">
          {_tx(d.battery_powered && (
            <Field group label={`Battery: ${num(d.runtime.battery, 0)}%`}>
              <div className="flex flex-wrap gap-1.5">
                {[100, 50, 18, 6].map((b) => (
                  <Button key={b} size="sm" onClick={() => post(`/api/admin/sensors/${id}`, { battery: b }, `Battery ${b}%`)}>
                    {b}%
                  </Button>
                ))}
              </div>
            </Field>
          ))}
          <Field group label="Connection">
            <div className="flex flex-wrap gap-1.5">
              {(['online', 'intermittent', 'offline'] as const).map((c) => (
                <Button key={c} size="sm" onClick={() => post(`/api/admin/sensors/${id}`, { connection: c }, `${id} ${c}`)}>
                  {c}
                </Button>
              ))}
            </div>
          </Field>
        </div>
      </div>
      <Field group label="Simulate a failure" className="mt-3">
        <div className="flex flex-wrap gap-1.5">
          {SENSOR_FAULTS.map(([f, label]) => (
            <Button key={f} size="sm" variant="secondary" onClick={() => post('/api/admin/faults', { fault: f, device_id: id }, `${label}: ${id}`)} disabled={f === 'low_battery' && !d.battery_powered}>
              {label}
            </Button>
          ))}
        </div>
      </Field>
    </Section>
  )
}

function ValveTesting() {
  const snap = useSnap()
  const valves = snap.devices.filter((d) => d.type === 'valve' && d.source !== 'external')
  const [id, setId] = useState(valves[0]?.id ?? '')
  const v = snap.devices.find((x) => x.id === id) as Device | undefined
  if (!v) return null
  return (
    <Section title="Valve testing" subtitle="Operate a valve or make it misbehave">
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Valve" className="min-w-52 flex-1">
          <Select value={id} onChange={(e) => setId(e.target.value)}>
            {valves.map((x) => (
              <option key={x.id} value={x.id}>
                {_tx(x.name)}
              </option>
            ))}
          </Select>
        </Field>
        <div className="num pb-1.5 text-sm">{deviceReading(v)}</div>
        <ValveButtons valve={v} size="md" />
      </div>
      <Field group label="Simulate a failure" className="mt-3">
        <div className="flex flex-wrap gap-1.5">
          {VALVE_FAULTS.map(([f, label]) => (
            <Button key={f} size="sm" onClick={() => post('/api/admin/faults', { fault: f, device_id: id }, `${label}: ${id}`)}>
              {label}
            </Button>
          ))}
        </div>
      </Field>
    </Section>
  )
}

function WaterTesting({ truth }: { truth: Truth | null }) {
  const snap = useSnap()
  const [zone, setZone] = useState(snap.zones[0]?.id ?? '')
  const [tank, setTank] = useState(60)
  const sim = snap.devices.filter((d) => d.source !== 'external')
  const pumps = sim.filter((d) => d.type === 'pump').map((d) => d.id)
  const gateways = sim.filter((d) => d.type === 'gateway').map((d) => d.id)
  const hasTank = sim.some((d) => d.type === 'tank')
  return (
    <Section title="Water system testing" subtitle="Pumps, pressure, pipes and the storage tank">
      <div className="space-y-3">
        <Field group label="Pipes and pressure">
          <div className="flex flex-wrap gap-1.5">
            <Button size="sm" variant="danger" onClick={() => post('/api/admin/faults', { fault: 'leak' }, 'Leak simulated')}>
              {_t('Pipe leak (main line)')}
            </Button>
            <Button size="sm" onClick={() => post('/api/admin/faults', { fault: 'low_pressure' }, 'Low pressure simulated')}>
              {_t('Low pressure')}
            </Button>
            <Button size="sm" onClick={() => post('/api/admin/faults', { fault: 'high_pressure' }, 'High pressure simulated')}>
              {_t('High pressure')}
            </Button>
          </div>
        </Field>
        <Field group label="Pumps">
          <div className="flex flex-wrap gap-1.5">
            {pumps.map((p) => (
              <span key={p} className="inline-flex gap-1.5">
                <Button size="sm" onClick={() => post('/api/admin/faults', { fault: 'pump_failure', device_id: p }, `${p} failure`)}>{_t('{a} failure', { a: _v(p) })}</Button>
                <Button size="sm" onClick={() => post('/api/admin/faults', { fault: 'overheating', device_id: p }, `${p} overheating`)}>{_t('{a} overheat', { a: _v(p) })}</Button>
              </span>
            ))}
            {gateways.map((g) => (
              <Button key={g} size="sm" onClick={() => post('/api/admin/faults', { fault: 'offline', device_id: g }, 'Gateway offline')}>
                {_t(gateways.length > 1 ? `Gateway offline (${g})` : 'Gateway offline')}
              </Button>
            ))}
            {!pumps.length && !gateways.length && <p className="text-xs text-gray-500">{_t('No simulated pump or gateway on this farm. Add one on the map to test it.')}</p>}
          </div>
        </Field>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field group label="Blocked pipe in zone">
            <div className="flex gap-2">
              <Select value={zone} onChange={(e) => setZone(e.target.value)}>
                {snap.zones.map((z) => (
                  <option key={z.id} value={z.id}>
                    {_tx(z.name)}
                  </option>
                ))}
              </Select>
              <Button onClick={() => post('/api/admin/faults', { fault: 'pipe_blockage', zone_id: zone }, 'Blockage simulated')}>{_t('Block')}</Button>
            </div>
          </Field>
          {hasTank && <Field group label={`Tank level (now ${num(truth?.tank_pct ?? snap.overview.tank_level, 0)}%)`}>
            <div className="flex items-center gap-2">
              <input type="range" min={0} max={100} value={tank} onChange={(e) => setTank(Number(e.target.value))} className="flex-1 accent-brand-700" aria-label={_t('Tank level')} />
              <span className="num w-10 text-sm">{tank}%</span>
              <Button size="sm" onClick={() => post('/api/admin/tank', { level: tank }, `Tank set to ${tank}%`)}>
                {_t('Set')}
              </Button>
            </div>
          </Field>}
        </div>
      </div>
    </Section>
  )
}

function WeatherTesting({ presets }: { presets: string[] }) {
  const snap = useSnap()
  const [t, setT] = useState('')
  const [h, setH] = useState('')
  const [w, setW] = useState('')
  const apply = () => {
    const body: Record<string, number> = {}
    if (t !== '') body.temperature = Number(t)
    if (h !== '') body.humidity = Number(h)
    if (w !== '') body.wind_speed = Number(w)
    if (Object.keys(body).length) post('/api/admin/weather', body, 'Weather changed')
  }
  return (
    <Section title="Weather testing" subtitle={snap.weather.source === 'open-meteo' ? 'Real weather is in use. A test below switches to simulated weather; "Normal" returns to the real forecast.' : `Current test weather: ${PRESET_LABEL[snap.weather.preset] ?? snap.weather.preset}`}>
      <div className="flex flex-wrap gap-1.5">
        {presets.map((p) => (
          <Button key={p} size="sm" variant={snap.weather.preset === p ? 'primary' : 'secondary'} onClick={() => post('/api/admin/weather', { preset: p }, PRESET_LABEL[p] ?? p)}>
            {PRESET_LABEL[p] ?? p}
          </Button>
        ))}
      </div>
      <div className="mt-3 grid grid-cols-3 gap-2">
        <Field label="Temperature °C">
          <Input type="number" value={t} onChange={(e) => setT(e.target.value)} placeholder={num(snap.weather.current.temperature as number, 0)} />
        </Field>
        <Field label="Humidity %">
          <Input type="number" value={h} onChange={(e) => setH(e.target.value)} placeholder={num(snap.weather.current.humidity as number, 0)} />
        </Field>
        <Field label="Wind km/h">
          <Input type="number" value={w} onChange={(e) => setW(e.target.value)} placeholder={num(snap.weather.current.wind_speed as number, 0)} />
        </Field>
      </div>
      <div className="mt-2 flex gap-2">
        <Button size="sm" onClick={apply} disabled={t === '' && h === '' && w === ''}>
          {_t('Fix these values')}
        </Button>
        <Button size="sm" variant="ghost" onClick={() => post('/api/admin/weather', { clear_overrides: true }, 'Overrides cleared')}>
          {_t('Clear fixed values')}
        </Button>
      </div>
    </Section>
  )
}

function ActiveFaults({ truth }: { truth: Truth | null }) {
  const snap = useSnap()
  if (!truth) return null
  const dev = Object.entries(truth.device_faults).flatMap(([id, fs]) => Object.keys(fs).map((f) => ({ id, f })))
  const sys = Object.keys(truth.system_faults)
  const blocked = Object.entries(truth.zones).filter(([, z]) => z.blockage).map(([id]) => id)
  const total = dev.length + sys.length + blocked.length
  return (
    <Section title={`Active simulated faults (${total})`} subtitle="What is really wrong in the simulator. The dashboard only sees what the devices report.">
      {_tx(total === 0 ? (
        <p className="text-sm text-gray-500">{_t('No faults injected. The simulated farm is healthy.')}</p>
      ) : (
        <ul className="divide-y divide-gray-100">
          {dev.map(({ id, f }) => (
            <li key={id + f} className="flex items-center justify-between gap-2 py-1.5 text-sm">
              <span>
                <b>{id}</b> · {FAULT_LABEL[f] ?? f}
              </span>
              <Button size="sm" variant="ghost" icon={<X className="h-3.5 w-3.5" />} onClick={() => post('/api/admin/faults/clear', { fault: f, device_id: id }, 'Fault cleared')}>
                {_t('Clear')}
              </Button>
            </li>
          ))}
          {sys.map((f) => (
            <li key={f} className="flex items-center justify-between gap-2 py-1.5 text-sm">
              <span>
                <b>{_t('System')}</b> · {FAULT_LABEL[f] ?? f}
              </span>
              <Button size="sm" variant="ghost" icon={<X className="h-3.5 w-3.5" />} onClick={() => post('/api/admin/faults/clear', { fault: f }, 'Fault cleared')}>
                {_t('Clear')}
              </Button>
            </li>
          ))}
          {blocked.map((z) => (
            <li key={z} className="flex items-center justify-between gap-2 py-1.5 text-sm">
              <span>
                <b>{_tx(snap.zones.find((x) => x.id === z)?.name)}</b>{' '}{_t('· Pipe blockage')}
              </span>
              <Button size="sm" variant="ghost" icon={<X className="h-3.5 w-3.5" />} onClick={() => post('/api/admin/faults/clear', { fault: 'pipe_blockage', zone_id: z }, 'Fault cleared')}>
                {_t('Clear')}
              </Button>
            </li>
          ))}
        </ul>
      ))}
      <details className="mt-3 text-xs">
        <summary className="cursor-pointer font-medium text-gray-600">{_t('True values vs. what sensors report')}</summary>
        <table className="num mt-2 w-full">
          <thead className="text-left text-gray-500">
            <tr>
              <th className="py-1">{_t('Zone')}</th>
              <th className="py-1 text-right">{_t('True moisture')}</th>
              <th className="py-1 text-right">{_t('Measured')}</th>
            </tr>
          </thead>
          <tbody>
            {snap.zones.map((z) => (
              <tr key={z.id} className="border-t border-gray-100">
                <td className="py-1">{_tx(z.name)}</td>
                <td className="py-1 text-right">{num(truth.zones[z.id]?.moisture, 1)}%</td>
                <td className={clsx('py-1 text-right', z.metrics.moisture !== null && truth.zones[z.id] && Math.abs(z.metrics.moisture - truth.zones[z.id].moisture) > 5 && 'text-orange-700')}>{num(z.metrics.moisture, 1)}%</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="mt-2 text-gray-500">
          {Object.entries(truth.pressure).map(([c, p]) => `${c === 'MAINS' ? _t('Mains') : c} ${num(p, 2)} bar`).join(' · ')}
          {truth.tank_pct !== null && ` · ${_t('tank')} ${num(truth.tank_pct, 0)}%${truth.refilling ? ` ${_t('(refilling)')}` : ''}`}
        </div>
      </details>
    </Section>
  )
}

export default function Admin() {
  const snap = useSnap()
  const isAdmin = useCan('admin')
  const confirm = useStore((s) => s.confirm)
  const catalog = useHistory<Catalog>('/api/admin/catalog', 3600000)
  const truth = useHistory<Truth>(isAdmin ? '/api/admin/truth' : null, 2000)
  const recent = snap.alerts.filter((a) => a.status !== 'resolved').slice(0, 6)

  if (!isAdmin)
    return (
      <div className="space-y-4">
        <PageHeader title="Administration" />
        <Card>
          <div className="flex items-start gap-3 text-sm text-gray-700">
            <ShieldAlert className="h-5 w-5 shrink-0 text-orange-500" />
            <div>
              {_t('The testing dashboard is only available to administrators. Switch to')}{' '}<b>{_t('Demo Administrator')}</b>{' '}{_t('in the user menu (top right) to use it.')}
            </div>
          </div>
        </Card>
      </div>
    )

  const restoreDemo = async () => {
    if (!(await confirm({ title: 'Restore the demo farm?', message: `${snap.farm.name} is replaced by the demo farm with generated history. Users and the device key are kept.`, confirmLabel: 'Restore demo farm', tone: 'danger' }))) return
    await post('/api/setup/restore-demo', {}, 'Demo farm restored')
  }

  const clearHistory = async () => {
    if (!(await confirm({ title: 'Delete all history?', message: 'All recorded readings, water usage, events, alerts and reports are deleted. Zones, devices, schedules, settings and users are kept.', confirmLabel: 'Delete history', tone: 'danger' }))) return
    await post('/api/admin/clear-history', {}, 'History cleared')
  }

  return (
    <div className="space-y-4">
      <PageHeader
        title="Administration: testing dashboard"
        description="Control the simulated farm to test the monitoring, alerts and controls. Every change here acts on the simulator only, and the platform reacts exactly as it would to real devices."
        actions={
          <Badge tone="purple">
            <FlaskConical className="h-3.5 w-3.5" />{' '}{_t('Simulation mode')}
          </Badge>
        }
      />
      <div className="grid gap-4 xl:grid-cols-2">
        <div className="space-y-4">
          <SimControls speeds={catalog.data?.speeds ?? snap.sim.speeds} />
          {catalog.data && <Scenarios list={catalog.data.scenarios} />}
          {catalog.data && <AlertTests list={catalog.data.alert_tests} />}
          <ActiveFaults truth={truth.data} />
        </div>
        <div className="space-y-4">
          <SensorTesting />
          <ValveTesting />
          <WaterTesting truth={truth.data} />
          {catalog.data && <WeatherTesting presets={catalog.data.weather_presets} />}
        </div>
      </div>
      <div className="grid gap-4 xl:grid-cols-2">
        <Card title="Open alerts" bodyClass="space-y-2">
          {_tx(recent.length ? recent.map((a) => <AlertItem key={a.id} alert={a} compact />) : <p className="text-sm text-gray-500">{_t('No open alerts.')}</p>)}
        </Card>
        <Card title="Event log">
          <EventFeed events={snap.events} limit={14} />
        </Card>
      </div>
      <Card title="Danger zone" className="border-red-200" bodyClass="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm text-gray-700">{_t('Set up a different farm on the map. It replaces the current one.')}</p>
          <Link to="/setup" className="inline-flex min-h-9 items-center gap-1.5 rounded-md border border-gray-300 px-3 py-1.5 text-sm font-medium hover:bg-gray-50">
            <MapPinned className="h-4 w-4" /> {_t('Farm setup')}
          </Link>
        </div>
        {!snap.farm.is_demo && (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-gray-700">{_t('Go back to the demo farm (7 zones, 50 simulated devices, generated history).')}</p>
            <Button variant="danger" icon={<RotateCcw className="h-4 w-4" />} onClick={restoreDemo}>
              {_t('Restore demo farm')}
            </Button>
          </div>
        )}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm text-gray-700">{_t('Delete recorded history (readings, usage, events, alerts, reports). Configuration is kept.')}</p>
          <Button variant="danger" icon={<Trash2 className="h-4 w-4" />} onClick={clearHistory}>
            {_t('Delete history')}
          </Button>
        </div>
      </Card>
    </div>
  )
}
