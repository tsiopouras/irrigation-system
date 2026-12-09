// Water use and cost per zone, against monthly and season budgets.
import clsx from 'clsx'
import { Coins, Droplets, Gauge, Zap } from 'lucide-react'
import { useState } from 'react'
import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { compactTick, seriesColor, useHistory } from '../components/charts'
import { Button, Card, Field, Input, PageHeader, Segmented, Stat } from '../components/ui'
import { api } from '../lib/api'
import { fmtDay, num } from '../lib/format'
import { t as _t, tx as _tx, v as _v } from '../lib/i18n'
import { usePrefs } from '../lib/prefs'
import { runAction, useCan, useSnap } from '../lib/store'

interface ZoneUse {
  zone_id: string
  zone_name: string
  crop: string
  area_ha: number
  litres: number
  m3: number
  m3_per_ha: number
  water_cost: number
  kwh: number
  energy_cost: number
  total_cost: number
  budget_m3_month: number | null
  budget_m3_season: number | null
  month_m3: number
  season_m3: number
  month_pct: number | null
  season_pct: number | null
}
interface WaterSummary {
  period: string
  start: number
  end: number
  prices: { currency: string; water_price_per_m3: number; pump_kwh_per_m3: number; electricity_price_per_kwh: number; season_start: string }
  season_start_ts: number
  zones: ZoneUse[]
  unaccounted: { litres: number; m3: number; total_cost: number }
  total: { litres: number; m3: number; water_cost: number; kwh: number; energy_cost: number; total_cost: number }
  daily_m3: Record<string, number | string>[]
}

type Period = 'month' | 'season' | 'year' | 'week'

function Bar100({ pct }: { pct: number | null }) {
  if (pct === null) return <span className="text-xs text-gray-500">—</span>
  const tone = pct >= 100 ? 'bg-danger' : pct >= 90 ? 'bg-warn' : 'bg-brand-600'
  return (
    <div className="min-w-24">
      <div className="h-1.5 overflow-hidden rounded bg-gray-200">
        <div className={clsx('h-full', tone)} style={{ width: `${Math.min(100, pct)}%` }} />
      </div>
      <div className={clsx('mt-0.5 text-xs', pct >= 100 ? 'font-semibold text-red-700' : pct >= 90 ? 'text-orange-700' : 'text-gray-600')}>{pct}%</div>
    </div>
  )
}

export default function WaterPage() {
  const snap = useSnap()
  const canEdit = useCan('manager')
  const isAdmin = useCan('admin')
  const dark = usePrefs((s) => s.dark)
  const [period, setPeriod] = useState<Period>('month')
  const { data, error } = useHistory<WaterSummary>(`/api/water?period=${period}`, 15000)
  const [editing, setEditing] = useState<string | null>(null)
  const [budget, setBudget] = useState<{ month: string; season: string }>({ month: '', season: '' })
  const cur = data?.prices.currency ?? snap.settings.currency ?? '€'
  const money = (v: number | undefined) => `${cur}${num(v ?? 0, 2)}`
  const zoneIds = data?.zones.map((z) => z.zone_id) ?? []
  const saveBudget = async (zid: string) => {
    const toNum = (v: string) => (v.trim() === '' ? null : Number(v))
    if (await runAction(() => api.put(`/api/zones/${zid}/budget`, { month_m3: toNum(budget.month), season_m3: toNum(budget.season) }), { success: 'Budget saved', failure: 'The budget could not be saved' })) setEditing(null)
  }
  return (
    <div className="space-y-4">
      <PageHeader
        title="Water & costs"
        description="How much water each zone used, what it cost (water plus pump electricity), and how it compares with its budget."
        actions={
          <Segmented
            value={period}
            onChange={(v) => setPeriod(v as Period)}
            options={[
              { value: 'week', label: 'Last 7 days' },
              { value: 'month', label: 'This month' },
              { value: 'season', label: 'This season' },
              { value: 'year', label: 'This year' },
            ]}
          />
        }
      />
      {error && <p className="text-sm text-red-600">{error}</p>}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Stat label="Water used" value={num(data?.total.m3, 1)} unit="m³" icon={<Droplets className="h-4 w-4" />} hint={data ? _t('{a} L', { a: _v(data.total.litres.toLocaleString()) }) : undefined} />
        <Stat label="Water cost" value={money(data?.total.water_cost)} icon={<Coins className="h-4 w-4" />} hint={data ? _t('{a} per m³', { a: money(data.prices.water_price_per_m3) }) : undefined} />
        <Stat label="Pump electricity" value={money(data?.total.energy_cost)} icon={<Zap className="h-4 w-4" />} hint={data ? `${num(data.total.kwh, 0)} kWh` : undefined} />
        <Stat label="Total cost" value={money(data?.total.total_cost)} icon={<Gauge className="h-4 w-4" />} tone="water" />
      </div>
      {data && data.unaccounted.m3 > 0.05 && (
        <p className="rounded-md border border-orange-200 bg-orange-50 p-2.5 text-sm text-orange-900">
          {_t('{a} m³ ({b}) left the pumps without passing a zone valve: leaks or unmetered use.', { a: _v(num(data.unaccounted.m3, 1)), b: money(data.unaccounted.total_cost) })}
        </p>
      )}

      <Card title="Water per day" subtitle="Cubic metres by zone">
        {data && data.daily_m3.length ? (
          <ResponsiveContainer width="100%" height={240}>
            <BarChart data={data.daily_m3} margin={{ top: 4, right: 8, left: -8, bottom: 0 }}>
              <CartesianGrid strokeDasharray="3 3" stroke={dark ? '#2a332f' : '#e5e7eb'} vertical={false} />
              <XAxis dataKey="date" tickFormatter={(d) => fmtDay(new Date(String(d) + 'T12:00:00').getTime() / 1000)} tick={{ fontSize: 11, fill: dark ? '#a3ada8' : '#4b5563' }} />
              <YAxis tickFormatter={compactTick} tick={{ fontSize: 11, fill: dark ? '#a3ada8' : '#4b5563' }} />
              <Tooltip formatter={(v, n) => [`${num(Number(v), 2)} m³`, _tx(data.zones.find((z) => z.zone_id === n)?.zone_name ?? (n === '_unmetered' ? _t('Unaccounted') : String(n)))]} contentStyle={{ background: dark ? '#161b19' : '#fff', fontSize: 12 }} />
              <Legend formatter={(n) => _tx(data.zones.find((z) => z.zone_id === n)?.zone_name ?? (n === '_unmetered' ? _t('Unaccounted') : String(n)))} wrapperStyle={{ fontSize: 12 }} />
              {[...zoneIds, '_unmetered'].map((zid, i) => (
                <Bar key={zid} dataKey={zid} stackId="w" fill={zid === '_unmetered' ? '#ea7a0c' : seriesColor(zid, i)} />
              ))}
            </BarChart>
          </ResponsiveContainer>
        ) : (
          <p className="text-sm text-gray-500">{_t('No water used in this period yet.')}</p>
        )}
      </Card>

      <Card title="Zones" subtitle={data ? _t('Season since {a}', { a: data.prices.season_start }) : undefined} bodyClass="p-0">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[880px] text-sm">
            <thead className="bg-gray-50 text-left text-xs font-medium text-gray-500">
              <tr>
                <th className="px-4 py-2">{_t('Zone')}</th>
                <th className="px-3 py-2 text-right">m³</th>
                <th className="px-3 py-2 text-right">{_t('m³ per ha')}</th>
                <th className="px-3 py-2 text-right">{_t('Water')}</th>
                <th className="px-3 py-2 text-right">{_t('Electricity')}</th>
                <th className="px-3 py-2 text-right">{_t('Total')}</th>
                <th className="px-3 py-2">{_t('Month budget')}</th>
                <th className="px-3 py-2">{_t('Season budget')}</th>
                <th className="px-3 py-2" />
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {(data?.zones ?? []).map((z) => (
                <tr key={z.zone_id} className="align-top">
                  <td className="px-4 py-2">
                    <div className="font-medium">{_tx(z.zone_name)}</div>
                    <div className="text-xs text-gray-500">
                      {_tx(z.crop)} · {num(z.area_ha, 2)} ha
                    </div>
                  </td>
                  <td className="num px-3 py-2 text-right">{num(z.m3, 1)}</td>
                  <td className="num px-3 py-2 text-right">{num(z.m3_per_ha, 1)}</td>
                  <td className="num px-3 py-2 text-right">{money(z.water_cost)}</td>
                  <td className="num px-3 py-2 text-right">{money(z.energy_cost)}</td>
                  <td className="num px-3 py-2 text-right font-medium">{money(z.total_cost)}</td>
                  {editing === z.zone_id ? (
                    <>
                      <td className="px-3 py-2">
                        <Input type="number" min={0} className="w-24" placeholder="m³" value={budget.month} onChange={(e) => setBudget({ ...budget, month: e.target.value })} aria-label={_t('Month budget (m³)')} />
                      </td>
                      <td className="px-3 py-2">
                        <Input type="number" min={0} className="w-24" placeholder="m³" value={budget.season} onChange={(e) => setBudget({ ...budget, season: e.target.value })} aria-label={_t('Season budget (m³)')} />
                      </td>
                      <td className="px-3 py-2 text-right whitespace-nowrap">
                        <Button size="sm" variant="primary" onClick={() => saveBudget(z.zone_id)}>
                          {_t('Save')}
                        </Button>{' '}
                        <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>
                          {_t('Cancel')}
                        </Button>
                      </td>
                    </>
                  ) : (
                    <>
                      <td className="px-3 py-2">
                        {z.budget_m3_month ? (
                          <>
                            <div className="text-xs text-gray-600">{num(z.month_m3, 1)} / {num(z.budget_m3_month, 0)} m³</div>
                            <Bar100 pct={z.month_pct} />
                          </>
                        ) : (
                          <span className="text-xs text-gray-500">{_t('none')}</span>
                        )}
                      </td>
                      <td className="px-3 py-2">
                        {z.budget_m3_season ? (
                          <>
                            <div className="text-xs text-gray-600">{num(z.season_m3, 1)} / {num(z.budget_m3_season, 0)} m³</div>
                            <Bar100 pct={z.season_pct} />
                          </>
                        ) : (
                          <span className="text-xs text-gray-500">{_t('none')}</span>
                        )}
                      </td>
                      <td className="px-3 py-2 text-right">
                        {canEdit && (
                          <Button size="sm" onClick={() => { setEditing(z.zone_id); setBudget({ month: z.budget_m3_month?.toString() ?? '', season: z.budget_m3_season?.toString() ?? '' }) }}>
                            {_t('Budget')}
                          </Button>
                        )}
                      </td>
                    </>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="border-t border-gray-100 px-4 py-2 text-xs text-gray-500">{_t('A warning appears at 90% of a budget and when it is exceeded. Automatic irrigation stops for a zone whose budget is used up (unless that option is switched off in its rules).')}</p>
      </Card>

      {data && <Prices prices={data.prices} editable={isAdmin} />}
    </div>
  )
}

function Prices({ prices, editable }: { prices: WaterSummary['prices']; editable: boolean }) {
  const [p, setP] = useState(prices)
  const save = () => runAction(() => api.put('/api/settings', p), { success: 'Prices saved', failure: 'The prices could not be saved' })
  return (
    <Card title="Prices" subtitle="Used for every cost on this page and in reports">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
        <Field label="Currency symbol">
          <Input value={p.currency} maxLength={4} disabled={!editable} onChange={(e) => setP({ ...p, currency: e.target.value })} />
        </Field>
        <Field label="Water price per m³">
          <Input type="number" min={0} step="0.01" value={p.water_price_per_m3} disabled={!editable} onChange={(e) => setP({ ...p, water_price_per_m3: Number(e.target.value) })} />
        </Field>
        <Field label="Pump electricity per m³ (kWh)" hint="About 0.2–0.6 for drip; more for deep wells">
          <Input type="number" min={0} step="0.05" value={p.pump_kwh_per_m3} disabled={!editable} onChange={(e) => setP({ ...p, pump_kwh_per_m3: Number(e.target.value) })} />
        </Field>
        <Field label="Electricity price per kWh">
          <Input type="number" min={0} step="0.01" value={p.electricity_price_per_kwh} disabled={!editable} onChange={(e) => setP({ ...p, electricity_price_per_kwh: Number(e.target.value) })} />
        </Field>
        <Field label="Season starts (MM-DD)">
          <Input value={p.season_start} maxLength={5} disabled={!editable} onChange={(e) => setP({ ...p, season_start: e.target.value })} />
        </Field>
      </div>
      {editable && (
        <Button className="mt-3" variant="primary" onClick={save}>
          {_t('Save prices')}
        </Button>
      )}
    </Card>
  )
}
