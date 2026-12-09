import { ArrowLeft, Pencil, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { BatteryText, TYPE_ICON } from '../components/DeviceDrawer'
import { RangeTabs, TimeChart, useHistory, type Range } from '../components/charts'
import { ValveButtons, ZoneButtons } from '../components/controls'
import { AlertItem, EventFeed, RecommendationCard } from '../components/feed'
import { ZoneFormModal } from '../components/ZoneForm'
import { Badge, Button, Card, Details, Empty, HealthBadge, KeyValue, MoistureBar, PageHeader, Stat } from '../components/ui'
import { api } from '../lib/api'
import { ago, deviceReading, duration, fmtDateTime, fmtTime, litres, num, TYPE_LABEL, until } from '../lib/format'
import { runAction, useCan, useSnap, useStore } from '../lib/store'
import type { EventItem } from '../lib/types'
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
