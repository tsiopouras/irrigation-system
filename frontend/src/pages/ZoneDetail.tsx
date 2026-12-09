import { ArrowLeft, Pencil, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { BatteryText, TYPE_ICON } from '../components/DeviceDrawer'
import { RangeTabs, TimeChart, useHistory, type Range } from '../components/charts'
import { ValveButtons, ZoneButtons } from '../components/controls'
import { AlertItem, EventFeed, RecommendationCard } from '../components/feed'
import { ZoneFormModal } from '../components/ZoneForm'
import { Badge, Button, Card, Details, Empty, Field, HealthBadge, Input, KeyValue, MoistureBar, PageHeader, Select, Stat } from '../components/ui'
import { api } from '../lib/api'
import { ago, deviceReading, duration, fmtDateTime, fmtTime, litres, num, TYPE_LABEL, until } from '../lib/format'
import { runAction, useCan, useSnap, useStore } from '../lib/store'
import type { AutoIrrigation, EventItem, Zone } from '../lib/types'
import { ZoneStatusBadge } from './Overview'
import { t as _t, tx as _tx, v as _v } from '../lib/i18n'

type Pts = { points: Record<string, number>[] }

export default function ZoneDetail() {
  const { id } = useParams()
  const snap = useSnap()
  const nav = useNavigate()
  const openDevice = useStore((s) => s.openDevice)
  const confirm = useStore((s) => s.confirm)
  const canEdit = useCan('manager')
  const [range, setRange] = useState<Range>('24h')
  const [editing, setEditing] = useState(false)
  const zone = snap.zones.find((z) => z.id === id)
  const sensorIds = snap.devices.filter((d) => d.zone_id === id && d.type === 'soil_moisture_sensor').map((d) => d.id)
  const moist = useHistory<Pts>(zone && sensorIds.length ? `/api/history/devices?devices=${sensorIds.join(',')}&metric=soil_moisture&range=${range}` : null, 6000)
  const usage = useHistory<Pts>(zone ? `/api/history/usage?range=${range}` : null, 6000)
  const events = useHistory<EventItem[]>(zone ? `/api/events?zone_id=${zone.id}&limit=30` : null, 6000)

  if (!zone)
    return (
      <Empty>
        {_t('Zone not found.')}{' '}<Link to="/zones" className="text-water-700 hover:underline">{_t('Back to zones')}</Link>
      </Empty>
    )

  const m = zone.metrics
  const th = zone.thresholds_effective
  const devices = snap.devices.filter((d) => d.zone_id === zone.id)
  const valves = devices.filter((d) => d.type === 'valve')
  const others = devices.filter((d) => d.type !== 'valve')
  const alerts = snap.alerts.filter((a) => a.zone_id === zone.id && a.status !== 'resolved')
  const recs = snap.recommendations.filter((r) => r.zone_id === zone.id)
  const schedules = snap.schedules.filter((s) => s.zone_id === zone.id)
  const target = zone.daily_water_target_l

  const remove = async () => {
    const ok = await confirm({
      title: `Delete ${zone.name}?`,
      message: 'The zone and its schedules are removed. Its valves and sensors stay installed but are no longer assigned to a zone.',
      confirmLabel: 'Delete zone',
      tone: 'danger',
      details: [`${devices.length} devices will be unassigned`, `${schedules.length} schedules will be deleted`],
    })
    if (!ok) return
    const r = await runAction(() => api.del(`/api/zones/${zone.id}`), { success: 'Zone deleted' })
    if (r) nav('/zones')
  }

  return (
    <div className="space-y-4">
      <Link to="/zones" className="inline-flex items-center gap-1 text-sm text-gray-500 hover:text-gray-900">
        <ArrowLeft className="h-4 w-4" />{' '}{_t('All zones')}
      </Link>
      <PageHeader
        title={zone.name}
        description={
          <span className="flex flex-wrap items-center gap-2">
            <HealthBadge status={m.health} />
            <ZoneStatusBadge zone={zone} />
            <span>{_t('{a} · {b} ha · {c} · {d} soil', { a: _v(zone.crop_name), b: _v(num(zone.area_ha, 2)), c: _v(zone.environment === 'greenhouse' ? 'Greenhouse' : 'Open field'), d: _v(zone.soil_type) })}</span>
          </span>
        }
        actions={
          <>
            <ZoneButtons zone={zone} />
            {_tx(canEdit && (
              <>
                <Button icon={<Pencil className="h-4 w-4" />} onClick={() => setEditing(true)}>
                  {_t('Edit')}
                </Button>
                <Button variant="ghost" icon={<Trash2 className="h-4 w-4" />} onClick={remove} aria-label={_t('Delete zone')} />
              </>
            ))}
          </>
        }
      />
      {editing && <ZoneFormModal open onClose={() => setEditing(false)} zone={zone} />}

      {_tx(m.health !== 'ok' && (
        <div className={`rounded-lg border p-3 text-sm ${m.health === 'critical' ? 'border-red-200 bg-red-50 text-red-800' : 'border-orange-200 bg-orange-50 text-orange-800'}`}>{_tx(m.health_text)}</div>
      ))}
      {_tx(zone.runtime.run && (
        <div className="rounded-lg border border-water-100 bg-water-50 p-3 text-sm text-water-700">{_t('Irrigating since {a} ({b}), ends {c} ({d}).', { a: _v(fmtTime(zone.runtime.run.started_at)), b: _v(zone.runtime.run.source === 'schedule' ? 'scheduled' : `started by ${zone.runtime.run.started_by}`), c: _v(fmtTime(zone.runtime.run.ends_at)), d: _v(until(zone.runtime.run.ends_at, snap.sim.now)) })}</div>
      ))}

      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Stat label="Soil moisture" value={num(m.moisture, 0)} unit="%" tone={m.moisture === null ? 'default' : m.moisture < th.moisture_critical_low ? 'critical' : m.moisture < th.moisture_low || m.moisture > th.moisture_high ? 'warning' : 'ok'} hint={`${m.moisture_sensors_ok}/${m.moisture_sensors.length} sensors reporting`} />
        <Stat label="Soil temperature" value={num(m.soil_temperature, 1)} unit="°C" />
        <Stat label="Air temperature" value={num(m.temperature, 1)} unit="°C" hint={m.temperature_source} />
        <Stat label="Humidity" value={num(m.humidity, 0)} unit="%" hint={m.humidity_source} />
        <Stat label="Flow now" value={num(m.flow, 0)} unit="L/min" tone="water" hint={`${m.open_valves.length}/${m.valve_count} valves open`} />
        <Stat label="Water today" value={litres(m.litres_today)} hint={target ? `${num((m.litres_today / target) * 100, 0)}% of daily target` : 'no target set'} />
      </div>

      <div className="grid gap-4 xl:grid-cols-3">
        <div className="space-y-4 xl:col-span-2">
          <Card title="Soil moisture" subtitle="Each sensor in the zone. Shaded: target range; dashed: dry and critical limits" actions={<RangeTabs value={range} onChange={setRange} />}>
            <TimeChart
              data={moist.data?.points ?? []}
              range={range}
              height={250}
              unit="%"
              yDomain={[0, 100]}
              bands={[{ y1: th.moisture_low, y2: th.moisture_high, color: '#dcebe0' }]}
              refLines={[
                { y: th.moisture_low, label: `dry ${th.moisture_low}%`, color: '#ea7a0c' },
                { y: th.moisture_critical_low, label: `critical ${th.moisture_critical_low}%`, color: '#dc2626' },
              ]}
              series={sensorIds.map((sid, i) => ({ key: sid, name: sid, unit: '%', color: ['#2f7a4a', '#1f6f9f', '#7c3aed'][i % 3] }))}
              empty={sensorIds.length ? undefined : 'No soil moisture sensors in this zone.'}
            />
            <div className="mt-2">
              <MoistureBar value={m.moisture} th={th} />
            </div>
          </Card>

          <Card title="Water used" subtitle="Litres per period">
            <TimeChart data={(usage.data?.points ?? []).map((p) => ({ ts: p.ts, [zone.id]: p[zone.id] ?? 0 }))} range={range} height={200} series={[{ key: zone.id, name: 'Water used', type: 'bar', unit: 'L', color: '#2b87bd' }]} />
            <div className="num mt-2 grid grid-cols-3 gap-2 text-center text-xs text-gray-600">
              <div>
                {_t('Last 24 h')}{' '}<div className="text-sm font-semibold text-gray-900">{litres(m.litres_24h)}</div>
              </div>
              <div>
                {_t('Last 7 days')}{' '}<div className="text-sm font-semibold text-gray-900">{litres(m.litres_7d)}</div>
              </div>
              <div>
                {_t('Last irrigation')}{' '}<div className="text-sm font-semibold text-gray-900">{litres(zone.runtime.last_irrigation_litres)}</div>
              </div>
            </div>
          </Card>

          <Card title={`Valves (${valves.length})`} bodyClass="p-0">
            <ul className="divide-y divide-gray-100">
              {valves.map((v) => (
                <li key={v.id} className="flex flex-wrap items-center gap-3 px-4 py-2.5">
                  <button onClick={() => openDevice(v.id)} className="min-w-0 flex-1 text-left">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-medium text-gray-900 hover:underline">{_tx(v.name)}</span>
                      <HealthBadge status={v.runtime.status} />
                    </div>
                    <div className="text-xs text-gray-500">{_t('{a} · {b} · runtime today {c} · last opened {d}', { a: _v(v.id), b: _v(deviceReading(v)), c: _v(duration(v.runtime.runtime_today_s ?? 0)), d: _v(ago(v.runtime.last_activation ?? null, snap.sim.now)) })}</div>
                    {_tx(v.runtime.status !== 'ok' && <div className="text-xs text-orange-700">{_tx(v.runtime.status_text)}</div>)}
                  </button>
                  <ValveButtons valve={v} />
                </li>
              ))}
              {_tx(!valves.length && <li className="px-4 py-6 text-center text-sm text-gray-500">{_t('No valves assigned to this zone.')}</li>)}
            </ul>
          </Card>

          <Card title={`Sensors and other equipment (${others.length})`} bodyClass="p-0">
            <ul className="divide-y divide-gray-100">
              {others.map((d) => {
                const Icon = TYPE_ICON[d.type]
                return (
                  <li key={d.id}>
                    <button onClick={() => openDevice(d.id)} className="flex w-full items-center gap-3 px-4 py-2.5 text-left hover:bg-gray-50">
                      <Icon className="h-4 w-4 shrink-0 text-gray-500" />
                      <div className="min-w-0 flex-1">
                        <div className="text-sm font-medium text-gray-900">
                          {_tx(d.name)} <span className="font-normal text-gray-500">· {d.id}</span>
                        </div>
                        <div className="text-xs text-gray-500">
                          {TYPE_LABEL[d.type]} · {_t('last data {a}', { a: ago(d.runtime.last_seen, snap.sim.now) })}
                          {_tx(d.battery_powered && (
                            <>
                              {' '}
                              · <BatteryText value={d.runtime.battery} />
                            </>
                          ))}
                        </div>
                      </div>
                      <span className="num text-sm font-medium">{deviceReading(d)}</span>
                      <HealthBadge status={d.runtime.status} />
                    </button>
                  </li>
                )
              })}
            </ul>
          </Card>
        </div>

        <div className="space-y-4">
          {_tx(alerts.length > 0 && (
            <Card title={`Active alerts (${alerts.length})`} bodyClass="space-y-2">
              {alerts.map((a) => (
                <AlertItem key={a.id} alert={a} compact />
              ))}
            </Card>
          ))}
          {_tx(recs.length > 0 && (
            <Card title="Recommendation" bodyClass="space-y-2">
              {recs.map((r) => (
                <RecommendationCard key={r.id} rec={r} />
              ))}
            </Card>
          ))}
          <AutoCard zone={zone} />
          <Card title="Thresholds and targets" subtitle={zone.thresholds && Object.values(zone.thresholds).some((v) => v !== null) ? 'Custom values for this zone' : `${zone.crop_name} profile defaults`}>
            <KeyValue
              items={[
                ['Critical below', `${th.moisture_critical_low}%`],
                ['Dry below', `${th.moisture_low}%`],
                ['Target', `${th.moisture_target}%`],
                ['Too wet above', `${th.moisture_high}%`],
                ['Daily water target', target ? litres(target) : 'not set'],
                ['Pressure range', `${zone.pressure_min_bar}–${zone.pressure_max_bar} bar`],
              ]}
            />
          </Card>
          <Card title="Schedules" actions={<Link to="/schedules" className="text-xs font-medium text-water-700 hover:underline">{_t('Manage →')}</Link>}>
            {_tx(schedules.length === 0 ? (
              <p className="text-sm text-gray-500">{_t('No schedules for this zone.')}</p>
            ) : (
              <ul className="space-y-2">
                {schedules.map((s) => (
                  <li key={s.id} className="text-sm">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium">{_tx(s.name)}</span>
                      {_tx(s.enabled ? <Badge tone="green">{_t('Active')}</Badge> : <Badge>{_t('Paused')}</Badge>)}
                    </div>
                    <div className="text-xs text-gray-500">{_t('{a} at {b} for {c} min{d}', { a: _v(s.repeat_text), b: _v(s.start_time), c: _v(s.duration_min), d: _v(s.skip_if_rain && ' · skips if rain expected') })}</div>
                    {_tx(s.next_run && <div className="text-xs text-gray-500">{_t('Next: {a}', { a: _v(fmtDateTime(s.next_run)) })}</div>)}
                  </li>
                ))}
              </ul>
            ))}
          </Card>
          <Card title="Zone history">
            <EventFeed events={events.data ?? []} limit={15} />
            <Details>
              {_t('Zone id')} <code>{zone.id}</code> · <code>{zone.crop_id}</code> · {_t('{n} boundary points on the local farm grid (simulated layout, no GPS survey).', { n: zone.polygon.length })}
            </Details>
          </Card>
        </div>
      </div>
    </div>
  )
}

function AutoCard({ zone }: { zone: Zone }) {
  const canEdit = useCan('manager')
  const [editing, setEditing] = useState(false)
  const a = zone.auto
  const rt = zone.runtime.auto
  const toggle = () => runAction(() => api.put(`/api/zones/${zone.id}/auto`, { ...a, enabled: !a.enabled }), { success: a.enabled ? 'Automatic irrigation off' : 'Automatic irrigation on' })
  return (
    <Card
      title="Automatic irrigation"
      subtitle="Waters by itself when the soil gets dry, within the rules below"
      actions={
        canEdit && (
          <Button size="sm" variant={a.enabled ? 'secondary' : 'primary'} onClick={toggle}>
            {_t(a.enabled ? 'Switch off' : 'Switch on')}
          </Button>
        )
      }
    >
      {a.enabled ? (
        <div className="space-y-2 text-sm">
          <Badge tone="green">{_t('On')}</Badge>
          {rt?.status && <p className="rounded-md bg-gray-50 p-2 text-sm">{_t(rt.status)}</p>}
          <KeyValue
            items={[
              ['Starts below', `${num(rt?.start_level ?? a.start_below ?? zone.thresholds_effective.moisture_low, 0)}% ${a.start_below === null ? _t('(zone threshold)') : ''}`],
              ['Waters', a.mode === 'to_target' ? _t('until {a}% (at most {b} min)', { a: _v(zone.thresholds_effective.moisture_target), b: _v(a.max_duration_min) }) : _t('{a} min each time', { a: _v(a.duration_min) })],
              ['Windows', a.windows.length ? a.windows.map((w) => `${w.start}–${w.end}`).join(', ') : _t('any time')],
              ['Rain', a.skip_rain_mm === null ? _t('never skipped') : _t('skips if ≥ {a} mm forecast in 24 h', { a: _v(a.skip_rain_mm) })],
              ['Limits', _t('{a} runs a day, {b} h apart', { a: _v(a.max_runs_per_day), b: _v(a.min_interval_h) }) + (a.max_litres_per_day ? `, ${litres(a.max_litres_per_day)}/${_t('day')}` : '')],
              ['Runs today', String(rt?.runs_today ?? 0)],
            ]}
          />
        </div>
      ) : (
        <p className="text-sm text-gray-600">{_t('Off. Switch it on to water this zone whenever its soil moisture drops below the start level, inside the watering windows, unless rain is forecast. It never waters without a valid moisture reading.')}</p>
      )}
      {canEdit && (
        <Button size="sm" className="mt-3" icon={<Pencil className="h-3.5 w-3.5" />} onClick={() => setEditing(true)}>
          {_t('Edit rules')}
        </Button>
      )}
      {editing && <AutoForm zone={zone} onClose={() => setEditing(false)} />}
    </Card>
  )
}

function AutoForm({ zone, onClose }: { zone: Zone; onClose: () => void }) {
  const [a, setA] = useState<AutoIrrigation>(zone.auto)
  const set = (patch: Partial<AutoIrrigation>) => setA({ ...a, ...patch })
  const save = async () => {
    if (await runAction(() => api.put(`/api/zones/${zone.id}/auto`, a), { success: 'Automatic irrigation saved', failure: 'The rules could not be saved' })) onClose()
  }
  const optNum = (v: string) => (v === '' ? null : Number(v))
  return (
    <div className="fixed inset-0 z-[1100] flex items-end justify-center bg-black/50 sm:items-center sm:p-4" onMouseDown={onClose}>
      <div role="dialog" aria-modal="true" className="max-h-[92vh] w-full overflow-y-auto rounded-t-xl bg-surface p-4 shadow-xl sm:max-w-lg sm:rounded-xl" onMouseDown={(e) => e.stopPropagation()}>
        <h2 className="mb-3 text-base font-semibold">{_t('Automatic irrigation: {a}', { a: zone.name })}</h2>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="flex items-center gap-2 text-sm sm:col-span-2">
            <input type="checkbox" checked={a.enabled} onChange={(e) => set({ enabled: e.target.checked })} className="accent-brand-700" />
            {_t('Switched on')}
          </label>
          <Field label="Start when moisture is below (%)" hint={_t('Empty: the zone threshold ({a}%)', { a: zone.thresholds_effective.moisture_low })}>
            <Input type="number" min={1} max={95} value={a.start_below ?? ''} onChange={(e) => set({ start_below: optNum(e.target.value) })} />
          </Field>
          <Field label="How long">
            <Select value={a.mode} onChange={(e) => set({ mode: e.target.value as AutoIrrigation['mode'] })}>
              <option value="to_target">{_t('Until the target ({a}%)', { a: zone.thresholds_effective.moisture_target })}</option>
              <option value="fixed">{_t('A fixed time')}</option>
            </Select>
          </Field>
          {a.mode === 'fixed' && (
            <Field label="Minutes each run">
              <Input type="number" min={1} max={360} value={a.duration_min} onChange={(e) => set({ duration_min: Number(e.target.value) })} />
            </Field>
          )}
          <Field label="Longest run (minutes)">
            <Input type="number" min={1} max={360} value={a.max_duration_min} onChange={(e) => set({ max_duration_min: Number(e.target.value) })} />
          </Field>
          <Field label="Skip if rain forecast in 24 h is at least (mm)" hint="Empty: never skip for rain">
            <Input type="number" min={0} step="0.5" value={a.skip_rain_mm ?? ''} onChange={(e) => set({ skip_rain_mm: optNum(e.target.value) })} />
          </Field>
          <Field label="…with a chance of at least (%)">
            <Input type="number" min={0} max={100} value={a.rain_probability} onChange={(e) => set({ rain_probability: Number(e.target.value) })} />
          </Field>
          <Field label="Most runs a day">
            <Input type="number" min={1} max={24} value={a.max_runs_per_day} onChange={(e) => set({ max_runs_per_day: Number(e.target.value) })} />
          </Field>
          <Field label="Hours between runs">
            <Input type="number" min={0} max={72} step="0.5" value={a.min_interval_h} onChange={(e) => set({ min_interval_h: Number(e.target.value) })} />
          </Field>
          <Field label="Most water a day (litres)" hint="Empty: no cap">
            <Input type="number" min={0} value={a.max_litres_per_day ?? ''} onChange={(e) => set({ max_litres_per_day: optNum(e.target.value) })} />
          </Field>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={a.stop_at_target} onChange={(e) => set({ stop_at_target: e.target.checked })} className="accent-brand-700" />
            {_t('Stop early when the target is reached')}
          </label>
        </div>
        <div className="mt-3">
          <div className="mb-1 text-xs font-medium text-gray-600">{_t('Watering windows (farm time)')}</div>
          {a.windows.map((w, i) => (
            <div key={i} className="mb-1.5 flex items-center gap-2">
              <Input type="time" className="w-32" value={w.start} onChange={(e) => set({ windows: a.windows.map((x, j) => (j === i ? { ...x, start: e.target.value } : x)) })} aria-label={_t('From')} />
              –
              <Input type="time" className="w-32" value={w.end} onChange={(e) => set({ windows: a.windows.map((x, j) => (j === i ? { ...x, end: e.target.value } : x)) })} aria-label={_t('To')} />
              <Button size="sm" variant="ghost" aria-label={_t('Remove')} icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => set({ windows: a.windows.filter((_, j) => j !== i) })} />
            </div>
          ))}
          <Button size="sm" onClick={() => set({ windows: [...a.windows, { start: '06:00', end: '08:00' }] })}>
            {_t('Add window')}
          </Button>
          {a.windows.length === 0 && <p className="mt-1 text-xs text-gray-500">{_t('No windows: it may water at any time of day.')}</p>}
        </div>
        <div className="mt-4 flex justify-end gap-2 border-t border-gray-100 pt-3">
          <Button onClick={onClose}>{_t('Cancel')}</Button>
          <Button variant="primary" onClick={save}>
            {_t('Save')}
          </Button>
        </div>
      </div>
    </div>
  )
}
