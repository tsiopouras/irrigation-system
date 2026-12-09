import clsx from 'clsx'
import { Download, FileSpreadsheet, FileText, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { useHistory } from '../components/charts'
import { Badge, Button, Card, Empty, Field, Input, PageHeader, Segmented, SeverityIcon, Stat } from '../components/ui'
import { api } from '../lib/api'
import { dayStartInTz, fmtDateTime, isoDate, litres, num } from '../lib/format'
import { downloadsCapability } from '../lib/claude'
import { ENGINE } from '../lib/engine'
import { NEEDS_SERVER } from '../lib/preview'
import { runAction, useCan, useSnap, useStore } from '../lib/store'

/** Self-contained build: the report file comes from the in-browser engine and is saved through the page. */
async function engineExport(id: string, name: string, fmt: 'csv' | 'pdf') {
  const toast = useStore.getState().toast
  if (fmt === 'pdf') return toast({ tone: 'info', title: 'PDF', message: NEEDS_SERVER })
  const csv = await api.get<string>(`/api/reports/${id}/export.csv`).catch(() => null)
  if (csv === null) return toast({ tone: 'error', title: 'Export', message: 'Report not found.' })
  const downloads = await downloadsCapability()
  if (downloads) {
    try {
      await downloads.save({ filename: `${name}.csv`, data: new Blob([csv], { type: 'text/csv' }) })
      return toast({ tone: 'success', title: 'CSV saved' })
    } catch {
      /* declined or refused: fall back to the clipboard */
    }
  }
  if (!window.claude) {
    // an ordinary website: a normal file download
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }))
    const a = Object.assign(document.createElement('a'), { href: url, download: `${name}.csv` })
    document.body.append(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 10000)
    return toast({ tone: 'success', title: 'CSV saved' })
  }
  try {
    await navigator.clipboard.writeText(csv)
    toast({ tone: 'success', title: 'CSV copied to the clipboard' })
  } catch {
    toast({ tone: 'error', title: 'Export', message: 'This browser blocked both the download and the clipboard.' })
  }
}
import { t as _t, tx as _tx, v as _v } from '../lib/i18n'

type Kind = 'daily' | 'weekly' | 'monthly' | 'custom'

interface ZoneRow {
  zone_id: string
  zone_name: string
  crop: string
  area_ha: number
  litres: number
  irrigation_events: number
  irrigation_minutes: number
  moisture: { start: number | null; end: number | null; avg: number | null; min: number | null; max: number | null; trend: string; change?: number }
  alerts: number
  faults: number
  unresolved_faults: number
  fault_titles: string[]
  target_litres: number | null
  percent_of_target: number | null
  runs_when_wet: number
  summary: string
}

interface Report {
  id: string
  kind: Kind
  title: string
  start: number
  end: number
  generated_at: number
  generated_by: string
  simulated: boolean
  totals: { water_litres: number; metered_to_zones_litres: number; unaccounted_litres: number; unaccounted_percent: number; irrigation_events: number; irrigation_minutes: number; days: number }
  zones: ZoneRow[]
  weather: { rain_mm: number; temp_min: number | null; temp_max: number | null; temp_avg: number | null; humidity_avg: number | null; wind_max: number | null }
  alerts: { by_severity: Record<string, number>; total: number; resolved: number; unresolved: number; list: { id: string; title: string; severity: 'info' | 'warning' | 'critical'; status: string; created_at: number; resolved_at: number | null; zone_id: string | null; rule: string }[] }
  equipment: { faults_detected: number; faults_resolved: number; faults_unresolved: number; devices_with_most_faults: { device_id: string; name: string; faults: number }[] }
  efficiency: { litres_per_ha_per_day: number; percent_of_target: number; unaccounted_percent: number; runs_when_soil_already_wet: number }
  summary: string
}

type ReportListItem = Pick<Report, 'id' | 'kind' | 'title' | 'start' | 'end' | 'generated_at' | 'totals'>

function ReportView({ report, onDeleted }: { report: Report; onDeleted: () => void }) {
  const canDelete = useCan('manager')
  const confirm = useStore((s) => s.confirm)
  const r = report
  const remove = async () => {
    if (!(await confirm({ title: 'Delete this report?', message: r.title, confirmLabel: 'Delete', tone: 'danger' }))) return
    if (await runAction(() => api.del(`/api/reports/${r.id}`), { success: 'Report deleted' })) onDeleted()
  }
  return (
    <div className="space-y-4">
      <Card
        title={r.title}
        subtitle={`Generated ${fmtDateTime(r.generated_at)} by ${r.generated_by} · from simulated data`}
        actions={
          <>
            <a href={ENGINE ? undefined : `/api/reports/${r.id}/export.pdf`} onClick={ENGINE ? () => void engineExport(r.id, `report-${r.kind}`, 'pdf') : undefined} role={ENGINE ? 'button' : undefined} className="inline-flex h-7 items-center gap-1 rounded-md border border-gray-300 bg-surface px-2 text-xs font-medium text-gray-800 hover:bg-gray-50">
              <FileText className="h-3.5 w-3.5" />{' '}{_t('PDF')}
            </a>
            <a href={ENGINE ? undefined : `/api/reports/${r.id}/export.csv`} onClick={ENGINE ? () => void engineExport(r.id, `report-${r.kind}`, 'csv') : undefined} role={ENGINE ? 'button' : undefined} className="inline-flex h-7 items-center gap-1 rounded-md border border-gray-300 bg-surface px-2 text-xs font-medium text-gray-800 hover:bg-gray-50">
              <FileSpreadsheet className="h-3.5 w-3.5" />{' '}{_t('CSV')}
            </a>
            {_tx(canDelete && <Button size="sm" variant="ghost" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={remove} aria-label={_t('Delete report')} />)}
          </>
        }
      >
        <p className="text-sm leading-relaxed text-gray-800">{_tx(r.summary)}</p>
      </Card>

      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Stat label="Water used" value={litres(r.totals.water_litres)} tone="water" hint={`${num(r.efficiency.litres_per_ha_per_day, 0)} L per ha per day`} />
        <Stat label="Of the water target" value={`${num(r.efficiency.percent_of_target, 0)}%`} tone={r.efficiency.percent_of_target > 120 ? 'warning' : 'default'} />
        <Stat label="Irrigation runs" value={r.totals.irrigation_events} hint={`${num(r.totals.irrigation_minutes / 60, 1)} hours in total`} />
        <Stat label="Unaccounted water" value={litres(r.totals.unaccounted_litres)} tone={r.totals.unaccounted_percent > 2 ? 'critical' : 'default'} hint={`${num(r.totals.unaccounted_percent, 1)}% of the total (possible leaks)`} />
        <Stat label="Rain" value={num(r.weather.rain_mm, 1)} unit="mm" hint={`${num(r.weather.temp_min, 0)}–${num(r.weather.temp_max, 0)} °C`} />
        <Stat label="Faults detected" value={r.equipment.faults_detected} tone={r.equipment.faults_unresolved ? 'warning' : 'default'} hint={`${r.equipment.faults_unresolved} still open`} />
      </div>

      <Card title="Zones" bodyClass="p-0">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[920px] text-sm">
            <thead className="bg-gray-50 text-left text-xs font-medium text-gray-500">
              <tr>
                <th className="px-4 py-2">{_t('Zone')}</th>
                <th className="px-3 py-2 text-right">{_t('Water')}</th>
                <th className="px-3 py-2 text-right">{_t('Of target')}</th>
                <th className="px-3 py-2 text-right">{_t('Runs')}</th>
                <th className="px-3 py-2">{_t('Soil moisture')}</th>
                <th className="px-3 py-2 text-right">{_t('Faults')}</th>
                <th className="px-3 py-2">{_t('Summary')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {r.zones.map((z) => (
                <tr key={z.zone_id} className="align-top">
                  <td className="px-4 py-2">
                    <div className="font-medium">{_tx(z.zone_name)}</div>
                    <div className="text-xs text-gray-500">{_t('{a} · {b} ha', { a: _v(z.crop), b: _v(num(z.area_ha, 1)) })}</div>
                  </td>
                  <td className="num px-3 py-2 text-right">{litres(z.litres)}</td>
                  <td className={clsx('num px-3 py-2 text-right', z.percent_of_target !== null && z.percent_of_target > 120 && 'text-orange-700')}>{_tx(z.percent_of_target === null ? '—' : `${z.percent_of_target}%`)}</td>
                  <td className="num px-3 py-2 text-right">
                    {z.irrigation_events}
                    {_tx(z.runs_when_wet > 0 && <div className="text-xs text-orange-700">{_t('{a} when wet', { a: _v(z.runs_when_wet) })}</div>)}
                  </td>
                  <td className="num px-3 py-2 text-xs">
                    {_tx(z.moisture.start === null ? (
                      'no data'
                    ) : (
                      <>
                        {num(z.moisture.start, 0)}% → {num(z.moisture.end, 0)}% <Badge tone={z.moisture.trend === 'falling' ? 'orange' : z.moisture.trend === 'rising' ? 'blue' : 'gray'}>{z.moisture.trend}</Badge>
                        <div className="text-gray-500">{_t('avg {a}%, range {b}–{c}%', { a: _v(num(z.moisture.avg, 0)), b: _v(num(z.moisture.min, 0)), c: _v(num(z.moisture.max, 0)) })}</div>
                      </>
                    ))}
                  </td>
                  <td className="num px-3 py-2 text-right">
                    {z.faults}
                    {_tx(z.unresolved_faults > 0 && <div className="text-xs text-red-600">{_t('{a} open', { a: _v(z.unresolved_faults) })}</div>)}
                  </td>
                  <td className="max-w-md px-3 py-2 text-xs text-gray-700">{_tx(z.summary)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card title={`Alerts in this period (${r.alerts.total})`} subtitle={`${r.alerts.by_severity.critical ?? 0} critical, ${r.alerts.by_severity.warning ?? 0} warnings, ${r.alerts.by_severity.info ?? 0} information · ${r.alerts.resolved} resolved`}>
          {_tx(r.alerts.list.length === 0 ? (
            <p className="text-sm text-gray-500">{_t('No alerts.')}</p>
          ) : (
            <ul className="max-h-80 divide-y divide-gray-100 overflow-y-auto">
              {r.alerts.list.slice(0, 100).map((a) => (
                <li key={a.id} className="flex items-start gap-2 py-1.5 text-sm">
                  <SeverityIcon severity={a.severity} className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span className="min-w-0 flex-1">{_tx(a.title)}</span>
                  <span className="num shrink-0 text-xs text-gray-500">{fmtDateTime(a.created_at)}</span>
                </li>
              ))}
            </ul>
          ))}
        </Card>
        <Card title="Equipment">
          <p className="mb-2 text-sm text-gray-700">{_t('{a} faults detected, {b} resolved, {c} still open at the end of the period.', { a: _v(r.equipment.faults_detected), b: _v(r.equipment.faults_resolved), c: _v(r.equipment.faults_unresolved) })}</p>
          {_tx(r.equipment.devices_with_most_faults.length > 0 && (
            <>
              <div className="mb-1 text-xs font-medium text-gray-500">{_t('Devices with the most faults')}</div>
              <ul className="divide-y divide-gray-100">
                {r.equipment.devices_with_most_faults.map((d) => (
                  <li key={d.device_id} className="flex justify-between py-1 text-sm">
                    <span>{_tx(d.name)}</span>
                    <span className="num text-gray-600">{d.faults}</span>
                  </li>
                ))}
              </ul>
            </>
          ))}
        </Card>
      </div>
    </div>
  )
}

export default function Reports() {
  const snap = useSnap()
  const [kind, setKind] = useState<Kind>('daily')
  const [from, setFrom] = useState(() => isoDate(snap.sim.now - 7 * 86400))
  const [to, setTo] = useState(() => isoDate(snap.sim.now))
  const [selected, setSelected] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const list = useHistory<ReportListItem[]>(`/api/reports?r=${refresh}`, 30000)
  const current = useHistory<Report>(selected ? `/api/reports/${selected}` : null, 600000)

  const generate = async () => {
    setBusy(true)
    const body =
      kind === 'custom'
        ? { kind, start: dayStartInTz(from, snap.sim.timezone), end: dayStartInTz(to, snap.sim.timezone) + 86400 }
        : { kind }
    const res = await runAction(() => api.post<Report>('/api/reports', body), { success: 'Report generated', failure: 'Report could not be generated' })
    setBusy(false)
    if (res) {
      setSelected(res.id)
      setRefresh((x) => x + 1)
    }
  }

  return (
    <div className="space-y-4">
      <PageHeader title="Reports" description="Water use, soil moisture trends, weather, alerts and equipment faults for a period. Summaries are written from the recorded (simulated) data. Export as PDF or CSV." />
      <Card bodyClass="flex flex-wrap items-end gap-3">
        <Field group label="Report period">
          <Segmented
            value={kind}
            onChange={setKind}
            options={[
              { value: 'daily', label: 'Last 24 h' },
              { value: 'weekly', label: 'Last 7 days' },
              { value: 'monthly', label: 'Last 30 days' },
              { value: 'custom', label: 'Custom' },
            ]}
          />
        </Field>
        {_tx(kind === 'custom' && (
          <>
            <Field label="From" className="w-40">
              <Input type="date" value={from} max={to} onChange={(e) => setFrom(e.target.value)} />
            </Field>
            <Field label="To" className="w-40">
              <Input type="date" value={to} min={from} max={isoDate(snap.sim.now)} onChange={(e) => setTo(e.target.value)} />
            </Field>
          </>
        ))}
        <Button variant="primary" icon={<Download className="h-4 w-4" />} onClick={generate} disabled={busy || (kind === 'custom' && (!from || !to || from > to))}>
          {_tx(busy ? 'Generating…' : 'Generate report')}
        </Button>
      </Card>

      <div className="grid gap-4 xl:grid-cols-[18rem_1fr]">
        <Card title="Saved reports" bodyClass="p-0">
          {_tx(!list.data?.length ? (
            <Empty>{_t('No reports yet. Generate one above.')}</Empty>
          ) : (
            <ul className="max-h-[70vh] divide-y divide-gray-100 overflow-y-auto">
              {list.data.map((r) => (
                <li key={r.id}>
                  <button onClick={() => setSelected(r.id)} className={clsx('w-full px-4 py-2 text-left hover:bg-gray-50', selected === r.id && 'bg-brand-50')}>
                    <div className="text-sm font-medium capitalize">{_t('{a} report', { a: _v(r.kind) })}</div>
                    <div className="text-xs text-gray-500">{_t(r.title).split('— ')[1]}</div>
                    <div className="num text-xs text-gray-500">{_t('{a} · generated {b}', { a: _v(litres(r.totals.water_litres)), b: _v(fmtDateTime(r.generated_at)) })}</div>
                  </button>
                </li>
              ))}
            </ul>
          ))}
        </Card>
        <div>
          {_tx(!selected ? (
            <Card>
              <Empty icon={<FileText className="h-6 w-6 text-gray-500" />}>{_t('Select a saved report or generate a new one.')}</Empty>
            </Card>
          ) : current.loading && !current.data ? (
            <div className="h-64 animate-pulse rounded-lg bg-gray-100" />
          ) : current.data ? (
            <ReportView
              report={current.data}
              onDeleted={() => {
                setSelected(null)
                setRefresh((x) => x + 1)
              }}
            />
          ) : (
            <Card>
              <Empty>{_tx(current.error ?? 'Report not found.')}</Empty>
            </Card>
          ))}
        </div>
      </div>
    </div>
  )
}
