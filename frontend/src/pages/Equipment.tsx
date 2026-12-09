import clsx from 'clsx'
import { Search, Wrench } from 'lucide-react'
import { useMemo, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { BatteryText, DeviceCardList, TYPE_ICON } from '../components/DeviceDrawer'
import { Card, toneOf, HealthBadge, Input, PageHeader, Select, SeverityIcon, StatusDot } from '../components/ui'
import { ago, deviceReading, fmtDate, HEALTH_LABEL, TYPE_LABEL } from '../lib/format'
import { useSnap, useStore } from '../lib/store'
import type { DeviceType, Health } from '../lib/types'
import { t as _t, tx as _tx, v as _v } from '../lib/i18n'

const TYPE_ORDER: DeviceType[] = ['valve', 'pump', 'tank', 'flow_meter', 'pressure_sensor', 'soil_moisture_sensor', 'temperature_sensor', 'humidity_sensor', 'weather_station', 'gateway']

export default function Equipment() {
  const snap = useSnap()
  const openDevice = useStore((s) => s.openDevice)
  const [params, setParams] = useSearchParams()
  const [q, setQ] = useState('')
  const type = params.get('type') ?? 'all'
  const status = params.get('status') ?? 'all'
  const zone = params.get('zone') ?? 'all'
  const setParam = (k: string, v: string) => {
    const p = new URLSearchParams(params)
    if (v === 'all') p.delete(k)
    else p.set(k, v)
    setParams(p, { replace: true })
  }

  const list = useMemo(
    () =>
      snap.devices
        .filter((d) => type === 'all' || d.type === type)
        .filter((d) => status === 'all' || d.runtime.status === status || (status === 'problem' && d.runtime.status !== 'ok'))
        .filter((d) => zone === 'all' || d.zone_id === zone || (zone === 'none' && !d.zone_id))
        .filter((d) => !q || `${d.id} ${d.name} ${d.install_location} ${d.model}`.toLowerCase().includes(q.toLowerCase()))
        .sort((a, b) => TYPE_ORDER.indexOf(a.type) - TYPE_ORDER.indexOf(b.type) || a.id.localeCompare(b.id)),
    [snap.devices, type, status, zone, q],
  )

  const faults = snap.alerts
    .filter((a) => a.status !== 'resolved' && a.target_type === 'device' && a.severity !== 'info')
    .sort((a, b) => (a.severity === b.severity ? b.created_at - a.created_at : a.severity === 'critical' ? -1 : 1))
  const counts = snap.overview.devices
  const maintenance = snap.alerts.filter((a) => a.status !== 'resolved' && a.rule === 'maintenance_due')

  return (
    <div className="space-y-4">
      <PageHeader title="Equipment health" description="All valves, pumps, sensors and controllers, with detected faults explained in plain language. Select a device for its history and maintenance log." />

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {(['ok', 'warning', 'critical', 'offline'] as Health[]).map((h) => (
          <button
            key={h}
            onClick={() => setParam('status', status === h ? 'all' : h)}
            className={clsx('rounded-lg border bg-surface p-3 text-left shadow-xs', status === h ? 'border-brand-600 ring-1 ring-brand-600' : 'border-gray-200 hover:border-gray-300')}
          >
            <div className="flex items-center gap-1.5 text-xs font-medium text-gray-500">
              <StatusDot status={h} /> {HEALTH_LABEL[h]}
            </div>
            <div className={clsx('num mt-1 text-xl font-semibold', h !== 'ok' && counts[h] > 0 ? toneOf(h).text : 'text-gray-900')}>{counts[h] ?? 0}</div>
          </button>
        ))}
      </div>

      {_tx(faults.length > 0 && (
        <Card title={`Detected faults (${faults.length})`} subtitle="What the monitoring engine found, why it matters and what to check">
          <ul className="space-y-3">
            {faults.map((a) => (
              <li key={a.id} className={clsx('rounded-md border p-3', a.severity === 'critical' ? 'border-red-200 bg-red-50/40' : 'border-orange-200 bg-orange-50/40')}>
                <div className="flex items-start gap-2">
                  <SeverityIcon severity={a.severity} className="mt-0.5 h-4 w-4 shrink-0" />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium text-gray-900">{_tx(a.title)}</span>
                      {a.device_ids.map((id) => (
                        <button key={id} onClick={() => openDevice(id)} className="touch-chip rounded bg-surface px-1.5 text-xs font-medium text-water-700 ring-1 ring-gray-200 hover:underline">
                          {id}
                        </button>
                      ))}
                    </div>
                    <div className="mt-1 grid gap-1 text-sm sm:grid-cols-2 sm:gap-4">
                      <p className="text-gray-700">
                        <span className="font-medium">{_t('What happened:')}{' '}</span>
                        {_tx(a.description)}
                      </p>
                      <p className="text-gray-700">
                        <span className="font-medium">{_t('What to check:')}{' '}</span>
                        {_tx(a.suggested_action)}
                      </p>
                    </div>
                    <div className="mt-1 text-xs text-gray-500">{_t('Detected {a}{b}', { a: _v(ago(a.created_at, snap.sim.now)), b: _v(a.status === 'acknowledged' && ` · acknowledged by ${a.acknowledged_by}`) })}</div>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </Card>
      ))}

      <Card
        title={`Devices (${list.length} of ${snap.devices.length})`}
        bodyClass="p-0"
        actions={
          <div className="flex flex-wrap gap-2">
            <div className="relative">
              <Search className="pointer-events-none absolute top-2 left-2 h-4 w-4 text-gray-500" />
              <Input className="w-40 pl-7" placeholder={_t('Search')} value={q} onChange={(e) => setQ(e.target.value)} />
            </div>
            <Select className="w-auto" value={type} onChange={(e) => setParam('type', e.target.value)} aria-label={_t('Type')}>
              <option value="all">{_t('All types')}</option>
              {TYPE_ORDER.map((t) => (
                <option key={t} value={t}>
                  {TYPE_LABEL[t]}
                </option>
              ))}
            </Select>
            <Select className="w-auto" value={status} onChange={(e) => setParam('status', e.target.value)} aria-label={_t('Status')}>
              <option value="all">{_t('Any status')}</option>
              <option value="problem">{_t('Any problem')}</option>
              {(['ok', 'warning', 'critical', 'offline'] as Health[]).map((h) => (
                <option key={h} value={h}>
                  {HEALTH_LABEL[h]}
                </option>
              ))}
            </Select>
            <Select className="w-auto" value={zone} onChange={(e) => setParam('zone', e.target.value)} aria-label={_t('Zone')}>
              <option value="all">{_t('All zones')}</option>
              {snap.zones.map((z) => (
                <option key={z.id} value={z.id}>
                  {_tx(z.name)}
                </option>
              ))}
              <option value="none">{_t('Shared / no zone')}</option>
            </Select>
          </div>
        }
      >
        <div className="md:hidden">
          <DeviceCardList devices={list} empty="No devices match the filters." />
        </div>
        <div className="hidden overflow-x-auto md:block">
          <table className="w-full min-w-[900px] text-sm">
            <thead className="bg-gray-50 text-left text-xs font-medium text-gray-500">
              <tr>
                <th className="px-4 py-2">{_t('Device')}</th>
                <th className="px-3 py-2">{_t('Zone')}</th>
                <th className="px-3 py-2">{_t('State')}</th>
                <th className="px-3 py-2">{_t('Health')}</th>
                <th className="px-3 py-2">{_t('Last data')}</th>
                <th className="px-3 py-2">{_t('Power')}</th>
                <th className="px-3 py-2">{_t('Maintenance')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {list.map((d) => {
                const Icon = TYPE_ICON[d.type]
                const z = snap.zones.find((x) => x.id === d.zone_id)
                const due = (d.last_maintenance_at ?? d.installed_at) + d.maintenance_interval_days * 86400
                const overdue = due < snap.sim.now
                return (
                  <tr key={d.id} className="cursor-pointer hover:bg-gray-50" onClick={() => openDevice(d.id)}>
                    <td className="px-4 py-2">
                      <div className="flex items-center gap-2">
                        <Icon className="h-4 w-4 shrink-0 text-gray-500" />
                        <div className="min-w-0">
                          <div className="font-medium text-gray-900">{_tx(d.name)}</div>
                          <div className="text-xs text-gray-500">
                            {d.id} · {TYPE_LABEL[d.type]}
                          </div>
                        </div>
                      </div>
                    </td>
                    <td className="px-3 py-2 text-gray-700">{_tx(z?.name ?? <span className="text-gray-500">{_t('shared')}</span>)}</td>
                    <td className="num px-3 py-2">{deviceReading(d)}</td>
                    <td className="px-3 py-2">
                      <HealthBadge status={d.runtime.status} />
                      {_tx(d.runtime.status !== 'ok' && <div className="mt-0.5 max-w-64 truncate text-xs text-gray-500" title={_tx(d.runtime.status_text)}>{_tx(d.runtime.status_text)}</div>)}
                    </td>
                    <td className="num px-3 py-2 text-xs text-gray-600">
                      {ago(d.runtime.last_seen, snap.sim.now)}
                      {_tx(d.runtime.connection === 'intermittent' && <div className="text-orange-700">{_t('intermittent')}</div>)}
                    </td>
                    <td className="px-3 py-2 text-xs">{_tx(d.battery_powered ? <BatteryText value={d.runtime.battery} /> : <span className="text-gray-500">{_t('mains')}</span>)}</td>
                    <td className={clsx('px-3 py-2 text-xs', overdue ? 'font-medium text-orange-700' : 'text-gray-600')}>
                      {_tx(overdue && <Wrench className="mr-1 inline h-3.5 w-3.5" />)}
                      {_tx(overdue ? 'due ' : 'next ')}
                      {fmtDate(due)}
                    </td>
                  </tr>
                )
              })}
              {_tx(!list.length && (
                <tr>
                  <td colSpan={7} className="px-4 py-8 text-center text-gray-500">
                    {_t('No devices match the filters.')}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
      {_tx(maintenance.length > 0 && (
        <p className="text-xs text-gray-500">{_t('{a} maintenance reminder{b} active. Record completed work from the device panel to clear it.', { a: _v(maintenance.length), b: _v(maintenance.length > 1 && 's') })}</p>
      ))}
    </div>
  )
}
