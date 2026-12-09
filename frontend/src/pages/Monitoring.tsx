import clsx from 'clsx'
import { LineChart, Search } from 'lucide-react'
import { useMemo, useState } from 'react'
import { BatteryText, DeviceCardList, TYPE_ICON } from '../components/DeviceDrawer'
import { RangeTabs, TimeChart, useHistory, type Range } from '../components/charts'
import { Card, HealthBadge, Input, PageHeader, Select, Stat } from '../components/ui'
import { ago, deviceReading, litres, num, TYPE_LABEL } from '../lib/format'
import { useSnap, useStore } from '../lib/store'
import type { DeviceType, Health } from '../lib/types'
import { t as _t, tx as _tx } from '../lib/i18n'

type Pts = { points: Record<string, number>[] }

const SENSOR_TYPES: DeviceType[] = ['soil_moisture_sensor', 'temperature_sensor', 'humidity_sensor', 'flow_meter', 'pressure_sensor']

function ZoneMetricChart({ metric, title, unit, range }: { metric: 'soil_moisture' | 'temperature' | 'humidity'; title: string; unit: string; range: Range }) {
  const snap = useSnap()
  const { data } = useHistory<Pts>(`/api/history/zones?metric=${metric}&range=${range}`, 6000)
  const zones = snap.zones.filter((z) => data?.points.some((p) => z.id in p))
  return (
    <Card title={title} subtitle={metric === 'soil_moisture' ? 'Average of the soil sensors in each zone' : 'Per zone'}>
      <TimeChart data={data?.points ?? []} range={range} height={230} unit={unit === '%' ? '%' : undefined} series={zones.map((z) => ({ key: z.id, name: z.name, unit }))} />
    </Card>
  )
}

function DeviceMetricChart({ ids, metric, title, unit, range, subtitle }: { ids: string[]; metric: string; title: string; unit: string; range: Range; subtitle?: string }) {
  const snap = useSnap()
  const { data } = useHistory<Pts>(`/api/history/devices?devices=${ids.join(',')}&metric=${metric}&range=${range}`, 6000)
  return (
    <Card title={title} subtitle={subtitle}>
      <TimeChart
        data={data?.points ?? []}
        range={range}
        height={230}
        series={ids.map((id, i) => ({ key: id, name: snap.devices.find((d) => d.id === id)?.name ?? id, unit, color: ['#1f6f9f', '#2f7a4a', '#b45309', '#7c3aed', '#0f766e'][i % 5] }))}
      />
    </Card>
  )
}

function UsageChart({ range }: { range: Range }) {
  const snap = useSnap()
  const { data } = useHistory<Pts>(`/api/history/usage?range=${range}`, 6000)
  return (
    <Card title="Water consumption" subtitle="Litres per period, stacked by zone">
      <TimeChart data={data?.points ?? []} range={range} height={230} series={snap.zones.map((z) => ({ key: z.id, name: z.name, type: 'bar' as const, stack: 'u', unit: 'L' }))} />
    </Card>
  )
}

export default function Monitoring() {
  const snap = useSnap()
  const openDevice = useStore((s) => s.openDevice)
  const [range, setRange] = useState<Range>('24h')
  const [type, setType] = useState<string>('all')
  const [zone, setZone] = useState<string>('all')
  const [status, setStatus] = useState<string>('all')
  const [q, setQ] = useState('')

  const sensors = useMemo(
    () =>
      snap.devices
        .filter((d) => SENSOR_TYPES.includes(d.type) || d.type === 'weather_station')
        .filter((d) => type === 'all' || d.type === type)
        .filter((d) => zone === 'all' || d.zone_id === zone || (zone === 'none' && !d.zone_id))
        .filter((d) => status === 'all' || d.runtime.status === status)
        .filter((d) => !q || `${d.id} ${d.name} ${d.install_location}`.toLowerCase().includes(q.toLowerCase())),
    [snap.devices, type, zone, status, q],
  )

  const pressureIds = snap.devices.filter((d) => d.type === 'pressure_sensor').map((d) => d.id)
  const flowIds = snap.devices.filter((d) => d.type === 'flow_meter').map((d) => d.id)
  const o = snap.overview
  const allSensors = snap.devices.filter((d) => SENSOR_TYPES.includes(d.type))
  const reporting = allSensors.filter((d) => d.runtime.connection !== 'offline' && d.runtime.valid).length

  return (
    <div className="space-y-4">
      <PageHeader
        title="Live monitoring"
        description="Every sensor on the farm and its trend. Values refresh automatically from the (simulated) devices."
        actions={<RangeTabs value={range} onChange={setRange} />}
      />
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Stat label="Average soil moisture" value={num(o.avg_moisture, 0)} unit="%" />
        <Stat label="Air temperature" value={num(o.air_temperature, 1)} unit="°C" />
        <Stat label="Air humidity" value={num(o.air_humidity, 0)} unit="%" />
        <Stat label="Water flow now" value={num(o.water.flow_now_lpm, 0)} unit="L/min" tone="water" />
        <Stat label="Main line pressure" value={num(o.pressure_main, 2)} unit="bar" />
        <Stat label="Sensors reporting" value={`${reporting} / ${allSensors.length}`} tone={reporting < allSensors.length ? 'warning' : 'ok'} hint={`Used today ${litres(o.water.today_l)}`} />
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <ZoneMetricChart metric="soil_moisture" title={_t('Soil moisture')} unit="%" range={range} />
        <UsageChart range={range} />
        <ZoneMetricChart metric="temperature" title={_t('Temperature')} unit="°C" range={range} />
        <ZoneMetricChart metric="humidity" title={_t('Air humidity')} unit="%" range={range} />
        <DeviceMetricChart ids={pressureIds} metric="pressure" title={_t('Water pressure')} unit="bar" range={range} subtitle="Pressure sensors on the main lines" />
        <DeviceMetricChart ids={flowIds} metric="flow" title={_t('Flow meters')} unit="L/min" range={range} subtitle="Flow measured on each circuit" />
      </div>

      <Card
        title={`Sensors (${sensors.length})`}
        subtitle="Select a row for history, maintenance and technical details"
        bodyClass="p-0"
        actions={
          <div className="flex flex-wrap gap-2">
            <div className="relative">
              <Search className="pointer-events-none absolute top-2 left-2 h-4 w-4 text-gray-500" />
              <Input className="w-40 pl-7" placeholder={_t('Search')} value={q} onChange={(e) => setQ(e.target.value)} />
            </div>
            <Select className="w-auto" value={type} onChange={(e) => setType(e.target.value)} aria-label={_t('Sensor type')}>
              <option value="all">{_t('All types')}</option>
              {[...SENSOR_TYPES, 'weather_station' as DeviceType].map((t) => (
                <option key={t} value={t}>
                  {TYPE_LABEL[t]}
                </option>
              ))}
            </Select>
            <Select className="w-auto" value={zone} onChange={(e) => setZone(e.target.value)} aria-label={_t('Zone')}>
              <option value="all">{_t('All zones')}</option>
              {snap.zones.map((z) => (
                <option key={z.id} value={z.id}>
                  {_tx(z.name)}
                </option>
              ))}
              <option value="none">{_t('Not in a zone')}</option>
            </Select>
            <Select className="w-auto" value={status} onChange={(e) => setStatus(e.target.value)} aria-label={_t('Status')}>
              <option value="all">{_t('Any status')}</option>
              {(['ok', 'warning', 'critical', 'offline'] as Health[]).map((s) => (
                <option key={s} value={s}>
                  {_tx(s === 'ok' ? 'Normal' : s[0].toUpperCase() + s.slice(1))}
                </option>
              ))}
            </Select>
          </div>
        }
      >
        <div className="md:hidden">
          <DeviceCardList devices={sensors} empty="No sensors match the filters." />
        </div>
        <div className="hidden overflow-x-auto md:block">
          <table className="w-full min-w-[860px] text-sm">
            <thead className="bg-gray-50 text-left text-xs font-medium text-gray-500">
              <tr>
                <th className="px-4 py-2">{_t('Sensor')}</th>
                <th className="px-3 py-2">{_t('Location')}</th>
                <th className="px-3 py-2 text-right">{_t('Reading')}</th>
                <th className="px-3 py-2">{_t('Normal range')}</th>
                <th className="px-3 py-2">{_t('Status')}</th>
                <th className="px-3 py-2">{_t('Last data')}</th>
                <th className="px-3 py-2">{_t('Battery')}</th>
                <th className="px-3 py-2"></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {sensors.map((d) => {
                const Icon = TYPE_ICON[d.type]
                const z = snap.zones.find((x) => x.id === d.zone_id)
                return (
                  <tr key={d.id} className="cursor-pointer hover:bg-gray-50" onClick={() => openDevice(d.id)}>
                    <td className="px-4 py-2">
                      <div className="flex items-center gap-2">
                        <Icon className="h-4 w-4 shrink-0 text-gray-500" />
                        <div>
                          <div className="font-medium text-gray-900">{d.id}</div>
                          <div className="text-xs text-gray-500">{TYPE_LABEL[d.type]}</div>
                        </div>
                      </div>
                    </td>
                    <td className="px-3 py-2">
                      <div>{_tx(z?.name ?? '—')}</div>
                      <div className="max-w-56 truncate text-xs text-gray-500">{_tx(d.install_location)}</div>
                    </td>
                    <td className={clsx('num px-3 py-2 text-right font-medium', d.runtime.status === 'critical' ? 'text-red-600' : d.runtime.status === 'warning' ? 'text-orange-700' : d.runtime.connection === 'offline' ? 'text-gray-500' : 'text-gray-900')}>
                      {deviceReading(d)}
                    </td>
                    <td className="num px-3 py-2 text-xs text-gray-500">{_tx(d.normal_min !== null && d.normal_max !== null ? `${d.normal_min}–${d.normal_max} ${d.unit ?? ''}` : '—')}</td>
                    <td className="px-3 py-2">
                      <HealthBadge status={d.runtime.status} />
                      {_tx(d.runtime.status !== 'ok' && <div className="mt-0.5 max-w-52 truncate text-xs text-gray-500" title={_tx(d.runtime.status_text)}>{_tx(d.runtime.status_text)}</div>)}
                    </td>
                    <td className="num px-3 py-2 text-xs text-gray-600">{ago(d.runtime.last_seen, snap.sim.now)}</td>
                    <td className="px-3 py-2 text-xs">{_tx(d.battery_powered ? <BatteryText value={d.runtime.battery} /> : <span className="text-gray-500">{_t('mains')}</span>)}</td>
                    <td className="px-3 py-2 text-right">
                      <span className="inline-flex items-center gap-1 text-xs font-medium text-water-700">
                        <LineChart className="h-3.5 w-3.5" />{' '}{_t('History')}
                      </span>
                    </td>
                  </tr>
                )
              })}
              {_tx(sensors.length === 0 && (
                <tr>
                  <td colSpan={8} className="px-4 py-8 text-center text-gray-500">
                    {_t('No sensors match the filters.')}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  )
}
