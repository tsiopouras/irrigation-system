import clsx from 'clsx'
import { CloudRain, Droplets, Gauge, MapPinned, Thermometer, Waves, Wind } from 'lucide-react'
import { useState } from 'react'
import { Link } from 'react-router-dom'
import { RangeTabs, TimeChart, useHistory, type Range } from '../components/charts'
import { ZoneButtons } from '../components/controls'
import { AlertItem, EventFeed, RecommendationCard } from '../components/feed'
import { Badge, Card, toneOf, HealthBadge, MoistureBar, PageHeader, StatusDot } from '../components/ui'
import { ago, fmtTime, HEALTH_LABEL, litres, num, until } from '../lib/format'
import { useCan, useSnap } from '../lib/store'
import type { Health, Zone } from '../lib/types'
import { t as _t, tx as _tx, v as _v } from '../lib/i18n'

export function ZoneStatusBadge({ zone }: { zone: Zone }) {
  const auto = zone.auto?.enabled ? <Badge tone="green" title={_t(zone.runtime.auto?.status ?? 'Automatic irrigation is on')}>{_t('Auto')}</Badge> : null
  const main = zone.runtime.paused ? <Badge tone="gray">{_t('Paused')}</Badge> : zone.metrics.status === 'irrigating' ? <Badge tone="blue">{_t('Irrigating')}</Badge> : <Badge tone="gray">{_t('Idle')}</Badge>
  return auto ? <span className="inline-flex gap-1">{main}{auto}</span> : main
}

export function ZoneCard({ zone }: { zone: Zone }) {
  const snap = useSnap()
  const m = zone.metrics
  return (
    <div className={clsx('flex flex-col rounded-lg border bg-surface p-3 shadow-xs', m.health === 'critical' ? 'border-red-200' : m.health === 'warning' ? 'border-orange-200' : 'border-gray-200')}>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <Link to={`/zones/${zone.id}`} className="block truncate text-sm font-semibold text-gray-900 hover:underline">
            {_tx(zone.name)}
          </Link>
          <div className="text-xs text-gray-500">{_t('{a} · {b} ha', { a: _v(zone.crop_name), b: _v(num(zone.area_ha, 1)) })}</div>
        </div>
        <div className="flex shrink-0 flex-col items-end gap-1">
          <HealthBadge status={m.health} />
          <ZoneStatusBadge zone={zone} />
        </div>
      </div>
      <div className="mt-3 flex items-baseline justify-between">
        <span className="text-xs text-gray-500">{_t('Soil moisture')}</span>
        <span className="num text-lg font-semibold">{_tx(m.moisture === null ? '—' : `${num(m.moisture, 0)}%`)}</span>
      </div>
      <MoistureBar value={m.moisture} th={zone.thresholds_effective} compact />
      <div className="num mt-2 grid grid-cols-2 gap-x-3 gap-y-0.5 text-xs text-gray-600">
        <span>{_t('Water today')}</span>
        <span className="text-right">{litres(m.litres_today)}</span>
        <span>{_t('Flow now')}</span>
        <span className={clsx('text-right', m.flow > 0 && 'font-medium text-water-700')}>{_t('{a} L/min', { a: _v(num(m.flow, 0)) })}</span>
        <span>{_tx(zone.runtime.run ? 'Ends' : 'Next run')}</span>
        <span className="text-right">
          {_tx(zone.runtime.run ? fmtTime(zone.runtime.run.ends_at) : zone.runtime.next_scheduled ? until(zone.runtime.next_scheduled, snap.sim.now) : 'none planned')}
        </span>
      </div>
      {_tx(m.health !== 'ok' && <p className={clsx('mt-2 line-clamp-2 text-xs', toneOf(m.health).text)}>{_tx(m.health_text)}</p>)}
      <div className="mt-auto pt-3">
        <ZoneButtons zone={zone} compact />
      </div>
    </div>
  )
}

function HealthBanner() {
  const snap = useSnap()
  const o = snap.overview
  const h: Health = o.health
  return (
    <div className={clsx('flex flex-wrap items-center gap-x-6 gap-y-3 rounded-lg border p-4', toneOf(h).border, toneOf(h).bg)}>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <StatusDot status={h} className="h-3 w-3" />
          <span className={clsx('text-base font-semibold', toneOf(h).text)}>{_t(h === 'ok' ? 'System healthy' : `System ${h === 'critical' ? 'critical' : h === 'warning' ? 'warning' : h === 'offline' ? 'offline' : 'no data'}`)}</span>
        </div>
        <p className="mt-1 text-sm text-gray-700">{_tx(o.health_text)}</p>
        <p className="mt-1 text-xs text-gray-600">{_t(snap.devices.some((d) => d.source === 'external') ? 'Last data received {a}' : 'Last data received {a} · all values simulated', { a: _v(ago(o.last_update, snap.sim.now)) })}</p>
      </div>
      <div className="num flex flex-wrap gap-2 text-sm">
        {(['ok', 'warning', 'critical', 'offline'] as Health[]).map((k) => (
          <Link key={k} to={`/equipment?status=${k}`} className="flex min-w-20 flex-col rounded-md border border-gray-200 bg-surface px-3 py-1.5 hover:border-gray-300">
            <span className="flex items-center gap-1.5 text-xs text-gray-500">
              <StatusDot status={k} /> {HEALTH_LABEL[k]}
            </span>
            <span className={clsx('text-lg font-semibold', k !== 'ok' && o.devices[k] > 0 && toneOf(k).text)}>{o.devices[k] ?? 0}</span>
          </Link>
        ))}
      </div>
    </div>
  )
}

function Metric({ icon, label, value, hint, tone }: { icon: React.ReactNode; label: string; value: React.ReactNode; hint?: React.ReactNode; tone?: string }) {
  return (
    <div className="flex items-start gap-2.5 py-2">
      <span className="mt-0.5 text-gray-500">{icon}</span>
      <div className="min-w-0 flex-1">
        <div className="text-xs text-gray-500">{_t(label)}</div>
        <div className={clsx('num text-base font-semibold text-gray-900', tone)}>{value}</div>
        {_tx(hint && <div className="text-xs text-gray-500">{hint}</div>)}
      </div>
    </div>
  )
}

function UsageChart() {
  const snap = useSnap()
  const [range, setRange] = useState<Range>('24h')
  const { data } = useHistory<{ points: Record<string, number>[] }>(`/api/history/usage?range=${range}`, 8000)
  const series = snap.zones.map((z) => ({ key: z.id, name: z.name, type: 'bar' as const, stack: 'u', unit: 'L' }))
  return (
    <Card title="Water consumption" subtitle="Litres per period, by zone" actions={<RangeTabs value={range} onChange={setRange} />}>
      <TimeChart data={data?.points ?? []} series={series} range={range} height={230} />
    </Card>
  )
}

function SetupBanner() {
  const snap = useSnap()
  const isAdmin = useCan('admin')
  const waiting = snap.devices.filter((d) => d.source === 'external' && d.runtime.connection === 'unknown').length
  let text: string | null = null
  let to = '/setup'
  let cta = 'Set up your farm'
  if (snap.farm.is_demo) {
    if (!isAdmin) return null
    text = 'You are looking at a demo farm. Draw your own farm on the map, place your equipment and test it with simulated devices.'
  } else if (!snap.zones.length) {
    text = 'Your farm has no irrigation zones yet. Draw them on the map.'
    to = '/map?draw=1'
    cta = 'Draw a zone'
  } else if (!snap.devices.length) {
    text = 'No equipment yet. Add your devices on the map, or add demo devices to try things out.'
    to = '/map'
    cta = 'Open the map'
  } else if (waiting) {
    text = _t('{a} real devices have not reported yet. Connect them with the farm’s device key.', { a: _v(waiting) })
    to = '/settings'
    cta = 'Connect devices'
  }
  if (!text) return null
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-lg border border-brand-200 bg-brand-50 p-3 text-sm text-brand-900">
      <MapPinned className="h-5 w-5 shrink-0" />
      <p className="min-w-0 flex-1">{_t(text)}</p>
      <Link to={to} className="rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-white hover:bg-accent-strong">
        {_t(cta)}
      </Link>
    </div>
  )
}

export default function Overview() {
  const snap = useSnap()
  const o = snap.overview
  const w = snap.weather
  const activeAlerts = snap.alerts.filter((a) => a.status !== 'resolved' && a.severity !== 'info').slice(0, 5)
  const irrigating = snap.zones.filter((z) => z.metrics.status === 'irrigating').length
  const rain = w.rain_next_24h
  return (
    <div className="space-y-4">
      <PageHeader title="Farm overview" description="Current state of the farm at a glance. Select a zone or device for details." />
      <SetupBanner />
      <HealthBanner />

      {/* Alerts first on mobile */}
      {_tx(activeAlerts.length > 0 && (
        <Card title={`Needs attention (${snap.alert_counts.critical + snap.alert_counts.warning})`} actions={<Link to="/alerts" className="text-xs font-medium text-water-700 hover:underline">{_t('All alerts →')}</Link>} bodyClass="space-y-2" className="lg:hidden">
          {activeAlerts.map((a) => (
            <AlertItem key={a.id} alert={a} compact />
          ))}
        </Card>
      ))}

      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <div className="rounded-lg border border-gray-200 bg-surface p-3 shadow-xs">
          <div className="flex items-center justify-between text-xs font-medium text-gray-500">
            {_t('Water flow now')}{' '}<Waves className="h-4 w-4 text-water-500" />
          </div>
          <div className="num mt-1 text-xl font-semibold text-water-700">
            {num(o.water.flow_now_lpm, 0)} <span className="text-sm font-normal text-gray-500">{_t('L/min')}</span>
          </div>
          <div className="text-xs text-gray-500">{_tx(irrigating ? `${irrigating} zone${irrigating > 1 ? 's' : ''} irrigating` : 'No zone irrigating')}</div>
        </div>
        <div className="rounded-lg border border-gray-200 bg-surface p-3 shadow-xs">
          <div className="flex items-center justify-between text-xs font-medium text-gray-500">
            {_t('Used today')}{' '}<Droplets className="h-4 w-4 text-water-500" />
          </div>
          <div className="num mt-1 text-xl font-semibold">{litres(o.water.today_l)}</div>
          <div className="text-xs text-gray-500">{_t('Est. end of day {a}', { a: _v(litres(o.water.estimated_today_l)) })}</div>
        </div>
        <div className="rounded-lg border border-gray-200 bg-surface p-3 shadow-xs">
          <div className="flex items-center justify-between text-xs font-medium text-gray-500">{_t('This week')}</div>
          <div className="num mt-1 text-xl font-semibold">{litres(o.water.week_l)}</div>
          <div className="text-xs text-gray-500">{_t('Yesterday {a}', { a: _v(litres(o.water.yesterday_l)) })}</div>
        </div>
        <div className="rounded-lg border border-gray-200 bg-surface p-3 shadow-xs">
          <div className="flex items-center justify-between text-xs font-medium text-gray-500">
            {_t('Main line pressure')}{' '}<Gauge className="h-4 w-4 text-gray-500" />
          </div>
          <div className="num mt-1 text-xl font-semibold">
            {num(o.pressure_main, 2)} <span className="text-sm font-normal text-gray-500">{_t('bar')}</span>
          </div>
          <div className="text-xs text-gray-500">{_t('Tank {a}% full', { a: _v(num(o.tank_level, 0)) })}</div>
        </div>
        <div className="rounded-lg border border-gray-200 bg-surface p-3 shadow-xs">
          <div className="flex items-center justify-between text-xs font-medium text-gray-500">{_t('Average soil moisture')}</div>
          <div className="num mt-1 text-xl font-semibold">{num(o.avg_moisture, 0)}%</div>
          <div className="text-xs text-gray-500">{_t('Soil temp {a} °C', { a: _v(num(o.avg_soil_temperature, 1)) })}</div>
        </div>
        <div className="rounded-lg border border-gray-200 bg-surface p-3 shadow-xs">
          <div className="flex items-center justify-between text-xs font-medium text-gray-500">{_t('Zones')}</div>
          <div className="num mt-1 text-xl font-semibold">
            {o.zones_active}
            <span className="text-sm font-normal text-gray-500">{_t('/ {a} running', { a: _v(o.zones_total) })}</span>
          </div>
          <div className="text-xs text-gray-500">{_t('{a} paused · {b} need attention', { a: _v(o.paused.length), b: _v(o.attention.length) })}</div>
        </div>
      </div>

      <div className="grid gap-4 xl:grid-cols-3">
        <div className="space-y-4 xl:col-span-2">
          <Card title="Irrigation zones" subtitle="Soil moisture bar: red is critically dry, orange is dry, green is target range, blue is too wet" actions={<Link to="/zones" className="text-xs font-medium text-water-700 hover:underline">{_t('Zone details →')}</Link>}>
            <div className="grid gap-3 sm:grid-cols-2 2xl:grid-cols-3">
              {snap.zones.map((z) => (
                <ZoneCard key={z.id} zone={z} />
              ))}
            </div>
          </Card>
          <UsageChart />
        </div>

        <div className="space-y-4">
          {_tx(activeAlerts.length > 0 && (
            <Card title={`Needs attention (${snap.alert_counts.critical + snap.alert_counts.warning})`} actions={<Link to="/alerts" className="text-xs font-medium text-water-700 hover:underline">{_t('All alerts →')}</Link>} bodyClass="space-y-2" className="hidden lg:block">
              {activeAlerts.map((a) => (
                <AlertItem key={a.id} alert={a} compact />
              ))}
            </Card>
          ))}

          <Card title="Weather" subtitle={`${w.current.condition ?? ''} · ${w.source === 'open-meteo' ? 'real forecast (Open-Meteo)' : 'simulated weather station'}`} actions={<Link to="/weather" className="text-xs font-medium text-water-700 hover:underline">{_t('Forecast →')}</Link>} bodyClass="grid grid-cols-2 gap-x-3 px-4 py-2">
            <Metric icon={<Thermometer className="h-4 w-4" />} label="Air temperature" value={`${num(o.air_temperature, 1)} °C`} />
            <Metric icon={<Droplets className="h-4 w-4" />} label="Humidity" value={`${num(o.air_humidity, 0)}%`} />
            <Metric icon={<Wind className="h-4 w-4" />} label="Wind" value={`${num(w.current.wind_speed as number, 0)} km/h`} />
            <Metric icon={<CloudRain className="h-4 w-4" />} label="Rain today" value={`${num(o.rain_today, 1)} mm`} tone={o.rain_today > 0 ? 'text-water-700' : undefined} />
            <div className="col-span-2 border-t border-gray-100 py-2 text-sm text-gray-700">
              {_tx(rain.mm >= 1 ? (
                <span>
                  <b className="text-water-700">{_t('Rain expected:')}</b>{' '}{_t('about {a} mm in the next 24 hours ({b}% chance), starting {c}.', { a: num(rain.mm, 1), b: num(rain.probability, 0), c: until(rain.starts_at, snap.sim.now) })}
                </span>
              ) : (
                <span>{_t('No significant rain expected in the next 24 hours ({a}% chance).', { a: _v(num(rain.probability, 0)) })}</span>
              ))}
            </div>
          </Card>

          <Card title="Upcoming irrigation" actions={<Link to="/schedules" className="text-xs font-medium text-water-700 hover:underline">{_t('Schedules →')}</Link>}>
            {_tx(o.running.length > 0 && (
              <ul className="mb-2 space-y-1.5">
                {o.running.map((r) => (
                  <li key={r.zone_id} className="flex items-center justify-between gap-2 rounded-md bg-water-50 px-2.5 py-1.5 text-sm">
                    <span className="font-medium text-water-700">{_t('{a}: irrigating', { a: _v(r.zone_name) })}</span>
                    <span className="num text-xs text-gray-600">{_t('{a} L/min · ends {b}', { a: _v(num(r.flow, 0)), b: _v(fmtTime(r.ends_at)) })}</span>
                  </li>
                ))}
              </ul>
            ))}
            {_tx(o.upcoming.length === 0 ? (
              <p className="text-sm text-gray-500">{_t('No scheduled runs in the next days.')}</p>
            ) : (
              <ul className="divide-y divide-gray-100">
                {o.upcoming.slice(0, 6).map((u) => (
                  <li key={u.schedule_id + u.at} className="flex items-center justify-between gap-2 py-1.5 text-sm">
                    <span className="min-w-0 truncate">
                      {_tx(u.zone_name)} <span className="text-gray-500">{_t('· {a} min', { a: _v(u.duration_min) })}</span>
                      {_tx(u.zone_paused && <Badge className="ml-1.5">{_t('zone paused')}</Badge>)}
                    </span>
                    <span className="num shrink-0 text-xs text-gray-600" title={fmtTime(u.at)}>
                      {until(u.at, snap.sim.now)}
                    </span>
                  </li>
                ))}
              </ul>
            ))}
          </Card>

          {_tx(snap.recommendations.length > 0 && (
            <Card title="Recommendations" subtitle="Rule-based suggestions with their reasons. They never change anything automatically." bodyClass="space-y-2">
              {snap.recommendations.slice(0, 4).map((r) => (
                <RecommendationCard key={r.id} rec={r} />
              ))}
            </Card>
          ))}

          <Card title="Recent activity">
            <EventFeed events={snap.events} limit={10} />
          </Card>
        </div>
      </div>
    </div>
  )
}
