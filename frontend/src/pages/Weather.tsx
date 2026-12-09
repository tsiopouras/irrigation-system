import { CloudRain, Droplets, Sun, Thermometer, Wind } from 'lucide-react'
import { useState } from 'react'
import { RangeTabs, TimeChart, useHistory, type Range } from '../components/charts'
import { RecommendationCard } from '../components/feed'
import { Badge, Card, Empty, PageHeader, SimTag, Stat } from '../components/ui'
import { fmtDay, fmtTime, num, until, ago } from '../lib/format'
import { useSnap } from '../lib/store'
import { t as _t, tx as _tx, v as _v } from '../lib/i18n'

export default function Weather() {
  const snap = useSnap()
  const w = snap.weather
  const c = w.current
  const [range, setRange] = useState<Range>('7d')
  const hist = useHistory<{ points: Record<string, number>[] }>(`/api/history/weather?range=${range}`, 10000)
  const hourly = w.hourly.map((h) => ({ ts: h.ts, temperature: h.temperature, rain_mm: h.rain_mm, rain_probability: h.rain_probability, humidity: h.humidity }))
  const rain = w.rain_next_24h
  const recs = snap.recommendations.filter((r) => ['delay_rain', 'skip_rain', 'heat'].includes(r.type))
  const rainSkips = snap.schedules.filter((s) => s.skip_if_rain)
  const online = c.station_online !== false

  return (
    <div className="space-y-4">
      <PageHeader
        title="Weather"
        description={w.source === 'open-meteo' ? 'Real weather for the farm\'s location (Open-Meteo forecast), used for irrigation decisions, rain skipping and recommendations.' : 'Conditions measured by the farm weather station, plus the forecast used for irrigation recommendations.'}
        actions={
          <>
            {w.source === 'open-meteo' ? <Badge tone="green">{_t('Real forecast · updated {a}', { a: _v(w.fetched_at ? ago(w.fetched_at, Date.now() / 1000) : '—') })}</Badge> : <SimTag />}
            {_tx(w.preset !== 'normal' && <Badge tone="orange">{_t('Test weather: {a}', { a: _v(w.preset.replace(/_/g, ' ')) })}</Badge>)}
          </>
        }
      />
      {_tx(!online && w.source !== 'open-meteo' && <div className="rounded-lg border border-gray-300 bg-gray-100 p-3 text-sm text-gray-700">{_t('The weather station is offline. Values below are the last ones received.')}</div>)}
      {w.available && w.source !== 'open-meteo' && !w.testing && (
        <div className="rounded-lg border border-orange-200 bg-orange-50 p-3 text-sm text-orange-900">{_t(w.error ? 'The real forecast could not be loaded ({a}); simulated weather is shown until it can. It is retried every 5 minutes.' : 'Loading the real forecast for the farm…', { a: w.error })}</div>
      )}
      {w.testing && <div className="rounded-lg border border-orange-200 bg-orange-50 p-3 text-sm text-orange-900">{_t('An administrator weather test is active, so simulated weather is shown. "Normal" in Administration → Weather testing returns to the real forecast.')}</div>}

      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Stat label="Air temperature" value={num(c.temperature as number, 1)} unit="°C" icon={<Thermometer className="h-4 w-4" />} hint={String(c.condition ?? '')} />
        <Stat label="Humidity" value={num(c.humidity as number, 0)} unit="%" icon={<Droplets className="h-4 w-4" />} />
        <Stat label="Wind" value={num(c.wind_speed as number, 0)} unit="km/h" icon={<Wind className="h-4 w-4" />} tone={(c.wind_speed as number) > 40 ? 'warning' : 'default'} />
        <Stat label="Rain today" value={num(w.rain_today, 1)} unit="mm" icon={<CloudRain className="h-4 w-4" />} tone={w.rain_today > 0 ? 'water' : 'default'} hint={(c.rain_rate as number) > 0 ? `raining ${num(c.rain_rate as number, 1)} mm/h` : 'not raining now'} />
        <Stat label="Sunlight" value={num(c.solar as number, 0)} unit="W/m²" icon={<Sun className="h-4 w-4" />} />
        <Stat label="Evaporation (ET₀)" value={num(w.et0, 2)} unit="mm/h" hint="How fast soil and crops lose water" />
      </div>

      <div className={`rounded-lg border p-3 text-sm ${rain.mm >= 1 ? 'border-water-100 bg-water-50 text-water-700' : 'border-gray-200 bg-surface text-gray-700'}`}>
        {rain.mm >= 1 ? (
          <>
            <b>{_t('Rain expected:')}</b>{' '}{_t('about {a} mm in the next 24 hours ({b}% chance), starting {c}.', { a: num(rain.mm, 1), b: num(rain.probability, 0), c: `${until(rain.starts_at, snap.sim.now)} (${fmtTime(rain.starts_at)})` })}
          </>
        ) : (
          <>{_t('No significant rain expected in the next 24 hours ({a}% chance).', { a: _v(num(rain.probability, 0)) })}</>
        )}{' '}
        <span className="text-gray-600">{_t('Schedules are never changed automatically.{a}{b}', { a: _v(' '), b: _v(rainSkips.length
            ? `${rainSkips.length} schedule${rainSkips.length > 1 ? 's are' : ' is'} set by a user to skip when rain is expected (${rainSkips.map((s) => s.name).join(', ')}).`
            : 'No schedule is set to skip for rain.') })}</span>
      </div>

      <div className="grid gap-4 xl:grid-cols-3">
        <Card title="Next 48 hours" subtitle="Temperature (line) and expected rain (bars)" className="xl:col-span-2">
          <TimeChart
            data={hourly}
            range="forecast"
            height={250}
            series={[
              { key: 'temperature', name: 'Temperature', unit: '°C', color: '#ea7a0c' },
              { key: 'rain_mm', name: 'Rain', unit: 'mm', type: 'bar', axis: 'right', color: '#2b87bd' },
            ]}
            yRightDomain={[0, 'auto']}
          />
        </Card>
        <Card title="7-day forecast" bodyClass="p-0">
          <ul className="divide-y divide-gray-100">
            {w.daily.map((d) => (
              <li key={d.date} className="flex items-center gap-3 px-4 py-2 text-sm">
                <span className="w-24 shrink-0 font-medium">{fmtDay(d.ts)}</span>
                <span className="min-w-0 flex-1 text-gray-600">{_tx(d.condition)}</span>
                <span className="num w-14 shrink-0 text-right text-xs text-water-700">{_tx(d.rain_mm >= 0.5 ? `${num(d.rain_mm, 1)} mm` : '')}</span>
                <span className="num w-20 shrink-0 text-right">
                  {num(d.temp_min, 0)}° / <b>{num(d.temp_max, 0)}°</b>
                </span>
              </li>
            ))}
          </ul>
        </Card>
      </div>

      <div className="grid gap-4 xl:grid-cols-3">
        <Card title="Weather history" subtitle="Measured by the farm weather station" actions={<RangeTabs value={range} onChange={setRange} />} className="xl:col-span-2">
          <TimeChart
            data={hist.data?.points ?? []}
            range={range}
            height={250}
            series={[
              { key: 'temperature', name: 'Temperature', unit: '°C', color: '#ea7a0c' },
              { key: 'humidity', name: 'Humidity', unit: '%', color: '#7c3aed', dashed: true },
              { key: 'rain_mm', name: 'Rain', unit: 'mm', type: 'bar', axis: 'right', color: '#2b87bd' },
            ]}
            yRightDomain={[0, 'auto']}
          />
        </Card>
        <Card title="Weather-based recommendations" subtitle="Suggestions only. They do not change schedules." bodyClass="space-y-2">
          {recs.length ? recs.map((r) => <RecommendationCard key={r.id} rec={r} />) : <Empty>{_t('No weather-related recommendations right now.')}</Empty>}
        </Card>
      </div>
    </div>
  )
}
