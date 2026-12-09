import { Battery, BatteryLow, Container, Cpu, Droplet, Droplets, Fan, Gauge, Radio, Thermometer, Waves, Wind } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../lib/api'
import { ago, deviceReading, duration, fmtDate, fmtDateTime, HEALTH_MEANING, num, TYPE_LABEL } from '../lib/format'
import { runAction, useCan, useSnap, useStore } from '../lib/store'
import type { Alert, Device, DeviceType, EventItem } from '../lib/types'
import { RangeTabs, TimeChart, useHistory, type Range } from './charts'
import { ValveButtons } from './controls'
import { EventFeed } from './feed'
import { Badge, Button, Card, Details, Drawer, Field, HealthBadge, Input, KeyValue, SeverityIcon, SimTag } from './ui'
import { t as _t, tx as _tx, v as _v } from '../lib/i18n'

export const TYPE_ICON: Record<DeviceType, (p: { className?: string }) => ReactNode> = {
  valve: (p) => <Droplet {...p} />,
  soil_moisture_sensor: (p) => <Droplets {...p} />,
  temperature_sensor: (p) => <Thermometer {...p} />,
  humidity_sensor: (p) => <Wind {...p} />,
  flow_meter: (p) => <Waves {...p} />,
  pressure_sensor: (p) => <Gauge {...p} />,
  pump: (p) => <Fan {...p} />,
  tank: (p) => <Container {...p} />,
  weather_station: (p) => <Radio {...p} />,
  gateway: (p) => <Cpu {...p} />,
}

export const CHART_METRIC: Partial<Record<DeviceType, { metric: string; unit: string; label: string }>> = {
  soil_moisture_sensor: { metric: 'soil_moisture', unit: '%', label: 'Soil moisture' },
  temperature_sensor: { metric: 'temperature', unit: '°C', label: 'Temperature' },
  humidity_sensor: { metric: 'humidity', unit: '%', label: 'Humidity' },
  flow_meter: { metric: 'flow', unit: 'L/min', label: 'Flow' },
  pressure_sensor: { metric: 'pressure', unit: 'bar', label: 'Pressure' },
  valve: { metric: 'flow', unit: 'L/min', label: 'Flow through valve' },
  pump: { metric: 'pressure', unit: 'bar', label: 'Outlet pressure' },
  tank: { metric: 'level', unit: '%', label: 'Tank level' },
  weather_station: { metric: 'temperature', unit: '°C', label: 'Air temperature' },
}

export function BatteryText({ value }: { value: number | null }) {
  if (value === null || value === undefined) return <span className="text-gray-500">{_t('mains')}</span>
  const low = value < 20
  return (
    <span className={low ? 'font-medium text-orange-700' : 'text-gray-700'}>
      {_tx(low ? <BatteryLow className="mr-1 inline h-3.5 w-3.5" /> : <Battery className="mr-1 inline h-3.5 w-3.5" />)}
      {num(value, 0)}%
    </span>
  )
}

export function DeviceHistory({ device, height = 200, defaultRange = '24h' }: { device: Device; height?: number; defaultRange?: Range }) {
  const [range, setRange] = useState<Range>(defaultRange)
  const cm = CHART_METRIC[device.type]
  const { data, loading } = useHistory<{ points: Record<string, number>[] }>(cm ? `/api/history/devices?devices=${device.id}&metric=${cm.metric}&range=${range}` : null)
  if (!cm) return <p className="text-sm text-gray-500">{_t('This device has no reading history.')}</p>
  const bands = device.normal_min !== null && device.normal_max !== null && device.type !== 'valve' && device.type !== 'pump' && device.type !== 'tank'
    ? [{ y1: device.normal_min, y2: device.normal_max, color: '#dcebe0' }]
    : undefined
  return (
    <div>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-medium text-gray-500">{_tx(cm.label)} ({cm.unit})</span>
        <RangeTabs value={range} onChange={setRange} />
      </div>
      {_tx(loading && !data ? (
        <div className="animate-pulse rounded bg-gray-100" style={{ height }} />
      ) : (
        <TimeChart data={data?.points ?? []} range={range} height={height} bands={bands} series={[{ key: device.id, name: cm.label, unit: cm.unit, color: device.type === 'valve' || device.type === 'flow_meter' ? '#1f6f9f' : '#2f7a4a', type: 'area' }]} />
      ))}
      {_tx(bands && <p className="mt-1 text-xs text-gray-500">{_t('Shaded band: normal operating range ({a}–{b} {c}).', { a: _v(device.normal_min), b: _v(device.normal_max), c: _v(device.unit) })}</p>)}
    </div>
  )
}

interface DeviceDetail {
  device: Device
  maintenance: { id: string; ts: number; kind: string; note: string; performed_by: string }[]
  alerts: Alert[]
  events: EventItem[]
  maintenance_due: number
}

export function DeviceDrawer() {
  const id = useStore((s) => s.selectedDevice)
  const close = useStore((s) => s.openDevice)
  const snap = useStore((s) => s.snap)
  const device = snap?.devices.find((d) => d.id === id)
  if (!id || !device || !snap) return null
  return (
    <Drawer open onClose={() => close(null)} title={device.name} subtitle={<span>{device.id} · {TYPE_LABEL[device.type]}</span>}>
      <DeviceDetailBody device={device} />
    </Drawer>
  )
}

export function DeviceDetailBody({ device, compact }: { device: Device; compact?: boolean }) {
  const snap = useSnap()
  const canMaintain = useCan('technician')
  const { data, error } = useHistory<DeviceDetail>(`/api/devices/${device.id}`, 5000)
  const [kind, setKind] = useState('')
  const [note, setNote] = useState('')
  const rt = device.runtime
  const zone = snap.zones.find((z) => z.id === device.zone_id)
  const due = data?.maintenance_due
  const save = async () => {
    if (!kind.trim()) return
    await runAction(() => api.post(`/api/devices/${device.id}/maintenance`, { kind, note }), { success: 'Maintenance recorded' })
    setKind('')
    setNote('')
  }
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <HealthBadge status={rt.status} />
        <SimTag real={device.source === 'external'} />
        {_tx(device.critical_device && <Badge tone="gray">{_t('Critical equipment')}</Badge>)}
      </div>
      <div className={`rounded-md border p-3 text-sm ${rt.status === 'ok' ? 'border-brand-200 bg-brand-50' : rt.status === 'critical' ? 'border-red-200 bg-red-50' : rt.status === 'warning' ? 'border-orange-200 bg-orange-50' : 'border-gray-200 bg-gray-50'}`}>
        <div className="font-medium text-gray-900">{_tx(rt.status_text)}</div>
        <div className="mt-0.5 text-gray-600">{HEALTH_MEANING[rt.status]}</div>
        {_tx(rt.issues.length > 1 && (
          <ul className="mt-1.5 space-y-0.5">
            {rt.issues.slice(1).map((i) => (
              <li key={i.id} className="flex items-center gap-1.5 text-gray-700">
                <SeverityIcon severity={i.severity} className="h-3.5 w-3.5" /> {_tx(i.title)}
              </li>
            ))}
          </ul>
        ))}
      </div>

      <div className="grid grid-cols-2 gap-3">
        <div className="rounded-md border border-gray-200 p-3">
          <div className="text-xs text-gray-500">{_t('Current reading')}</div>
          <div className="num mt-0.5 text-lg font-semibold">{deviceReading(device)}</div>
          {_tx(device.normal_min !== null && device.normal_max !== null && device.type !== 'valve' && (
            <div className="text-xs text-gray-500">{_t('Normal {a}–{b} {c}', { a: _v(device.normal_min), b: _v(device.normal_max), c: _v(device.unit) })}</div>
          ))}
        </div>
        <div className="rounded-md border border-gray-200 p-3">
          <div className="text-xs text-gray-500">{_t('Last communication')}</div>
          <div className="mt-0.5 text-lg font-semibold">{ago(rt.last_seen, snap.sim.now)}</div>
          <div className="text-xs text-gray-500">
            {_tx(rt.connection === 'intermittent' ? `${num(rt.missed_pct, 0)}% of messages missed` : rt.connection)}
            {device.battery_powered && <>{' '}{_t('· battery')}{' '}<BatteryText value={rt.battery} /></>}
          </div>
        </div>
      </div>

      {_tx(device.type === 'valve' && (
        <Card title="Valve control" bodyClass="space-y-2 text-sm">
          <div className="flex items-center justify-between gap-2">
            <div>
              <div>
                {_t('Position:')}{' '}<b>{_t(String(rt.readings.position ?? '—'))}</b>{' '}{_t('(requested:')}{' '}{_t(rt.desired ?? '')})
              </div>
              <div className="text-xs text-gray-500">{_t('Last opened {a} · runtime today {b} · nominal {c} L/min', { a: _v(ago(rt.last_activation ?? null, snap.sim.now)), b: _v(duration(rt.runtime_today_s ?? 0)), c: _v(device.nominal_flow_lpm) })}</div>
            </div>
            <ValveButtons valve={device} size="md" />
          </div>
          {rt.pending_command && (
            <p className="rounded bg-water-50 p-2 text-xs text-water-700">{_t('Command "{a}" sent. Waiting for the device to confirm.', { a: _t(rt.pending_command.action) })}</p>
          )}
          {_tx(rt.command_failed && (
            <p className="rounded bg-red-50 p-2 text-xs text-red-700">{_t('Last command failed: {a}', { a: _v(rt.command_failed.message) })}</p>
          ))}
        </Card>
      ))}

      {!compact && <DeviceHistory device={device} />}
      {compact && CHART_METRIC[device.type] && <DeviceHistory device={device} height={150} />}

      <Card title="Device information" bodyClass="text-sm">
        <KeyValue
          items={[
            ['Type', TYPE_LABEL[device.type]],
            ['Zone', zone ? <Link className="text-water-700 hover:underline" to={`/zones/${zone.id}`}>{_tx(zone.name)}</Link> : 'Not assigned to a zone'],
            ['Installed at', device.install_location || '—'],
            ['Map position', device.position.lat !== null ? `${num(device.position.x)} m E, ${num(device.position.y)} m N of the farm's south-west corner` : `${num(device.position.x)} m E, ${num(device.position.y)} m N (local farm grid, simulated)`],
            ['GPS', device.position.lat !== null ? `${device.position.lat?.toFixed(6)}, ${device.position.lng?.toFixed(6)}` : 'Not surveyed yet'],
            ['Communication', _t(device.comm)],
            ['Model / firmware', `${device.model || '—'} · ${device.firmware || '—'}`],
            ['Installed', fmtDate(device.installed_at)],
            ['Maintenance', due ? `every ${device.maintenance_interval_days} days · next due ${fmtDate(due)}` : '—'],
          ]}
        />
        <Details>
          <div className="space-y-1">
            <div>{_t('Readings:')}{' '}<code>{JSON.stringify(rt.readings)}</code></div>
            <div>{_t('Data quality:')}{' '}<code>{JSON.stringify(rt.quality)}</code></div>
            <div>{_t('Error codes:')}{' '}<code>{rt.error_codes.length ? rt.error_codes.join(', ') : 'none'}</code></div>
            <div>{_t('Signal: {a} dBm', { a: _v(rt.signal ?? '—') })}</div>
          </div>
        </Details>
      </Card>

      <Card title="Error history" subtitle="Alerts that involved this device">
        {_tx(error && <p className="text-sm text-red-600">{error}</p>)}
        {_tx(data?.alerts.length ? (
          <ul className="divide-y divide-gray-100">
            {data.alerts.slice(0, 12).map((a) => (
              <li key={a.id} className="flex items-start gap-2 py-1.5 text-sm">
                <SeverityIcon severity={a.severity} className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <div className="min-w-0 flex-1">
                  <div className="truncate">{_tx(a.title)}</div>
                  <div className="text-xs text-gray-500">
                    {fmtDateTime(a.created_at)} · {a.status}
                    {_tx(a.resolved_at && ` ${fmtDateTime(a.resolved_at)}`)}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-gray-500">{_t('No faults recorded.')}</p>
        ))}
      </Card>

      <Card title="Maintenance history">
        <ul className="divide-y divide-gray-100">
          {(data?.maintenance ?? []).map((m) => (
            <li key={m.id} className="py-1.5 text-sm">
              <div className="flex justify-between gap-2">
                <span>{_tx(m.kind)}</span>
                <span className="text-xs text-gray-500">{fmtDate(m.ts)}</span>
              </div>
              <div className="text-xs text-gray-500">
                {_t(m.note)} {m.performed_by && `· ${_t(m.performed_by)}`}
              </div>
            </li>
          ))}
        </ul>
        {_tx(canMaintain && (
          <div className="mt-3 grid gap-2 border-t border-gray-100 pt-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
            <Field label="Work done">
              <Input value={kind} onChange={(e) => setKind(e.target.value)} placeholder={_t('e.g. Battery replaced')} />
            </Field>
            <Field label="Note">
              <Input value={note} onChange={(e) => setNote(e.target.value)} />
            </Field>
            <Button onClick={save} disabled={!kind.trim()}>
              {_t('Record')}
            </Button>
          </div>
        ))}
      </Card>

      {_tx(!compact && (
        <Card title="Recent activity">
          <EventFeed events={data?.events ?? []} limit={10} />
        </Card>
      ))}
    </div>
  )
}

/** Phone layout for device tables: one tappable card per device. */
export function DeviceCardList({ devices, empty }: { devices: Device[]; empty: string }) {
  const snap = useSnap()
  const openDevice = useStore((s) => s.openDevice)
  if (!devices.length) return <p className="px-4 py-8 text-center text-sm text-gray-500">{_t(empty)}</p>
  return (
    <ul className="divide-y divide-gray-100">
      {devices.map((d) => {
        const Icon = TYPE_ICON[d.type]
        const z = snap.zones.find((x) => x.id === d.zone_id)
        return (
          <li key={d.id}>
            <button onClick={() => openDevice(d.id)} className="flex w-full items-start gap-3 px-4 py-3 text-left active:bg-gray-50">
              <Icon className="mt-0.5 h-5 w-5 shrink-0 text-gray-500" />
              <div className="min-w-0 flex-1">
                <div className="flex items-start justify-between gap-2">
                  <span className="text-sm font-medium text-gray-900">{_t(d.name)}</span>
                  <HealthBadge status={d.runtime.status} />
                </div>
                <div className="num mt-0.5 text-sm font-semibold">{deviceReading(d)}</div>
                {d.runtime.status !== 'ok' && <div className="mt-0.5 text-xs text-gray-600">{_t(d.runtime.status_text)}</div>}
                <div className="mt-1 flex flex-wrap gap-x-3 text-xs text-gray-500">
                  <span>{d.id}</span>
                  {z && <span>{_t(z.name)}</span>}
                  <span>{ago(d.runtime.last_seen, snap.sim.now)}</span>
                  {d.battery_powered && <BatteryText value={d.runtime.battery} />}
                </div>
              </div>
            </button>
          </li>
        )
      })}
    </ul>
  )
}
