import { useEffect, useRef, useState } from 'react'
import {
  Area,
  Bar,
  CartesianGrid,
  ComposedChart,
  Legend,
  Line,
  ReferenceArea,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'
import { api } from '../lib/api'
import { fmtDateTime, fmtDay, fmtTime } from '../lib/format'
import { locale, t } from '../lib/i18n'
import { usePrefs } from '../lib/prefs'
import { useStore } from '../lib/store'
import { Segmented } from './ui'
import { tx as _tx } from '../lib/i18n'

export type Range = '1h' | '24h' | '7d' | '30d'
export const RANGE_OPTIONS: { value: Range; label: string }[] = [
  { value: '1h', label: 'Last hour' },
  { value: '24h', label: '24 hours' },
  { value: '7d', label: '7 days' },
  { value: '30d', label: '30 days' },
]

export function RangeTabs({ value, onChange }: { value: Range; onChange: (r: Range) => void }) {
  return <Segmented size="sm" options={RANGE_OPTIONS} value={value} onChange={onChange} />
}

// Distinct, restrained palette for zones / series.
export const ZONE_COLORS: Record<string, string> = {
  'Z-NF': '#2f7a4a',
  'Z-SF': '#b45309',
  'Z-GHA': '#2b87bd',
  'Z-GHB': '#7c3aed',
  'Z-OR': '#d97706',
  'Z-VG': '#0f766e',
  'Z-VY': '#9f1239',
  _unmetered: '#dc2626',
}
const EXTRA = ['#475569', '#65a30d', '#0891b2', '#c026d3', '#ea580c', '#4f46e5']
export function seriesColor(key: string, i = 0): string {
  return ZONE_COLORS[key] ?? EXTRA[i % EXTRA.length]
}

/** Short axis labels: 16000 -> 16k, 1250000 -> 1.3M. */
export function compactTick(v: number): string {
  const a = Math.abs(v)
  if (a >= 1e6) return `${+(v / 1e6).toFixed(1)}M`
  if (a >= 1e4) return `${+(v / 1e3).toFixed(0)}k`
  if (a >= 1e3) return `${+(v / 1e3).toFixed(1)}k`
  return `${+v.toFixed(2)}`
}

export interface HistoryResult<T> {
  data: T | null
  loading: boolean
  error: string | null
}

/** Fetch a history endpoint and refresh it periodically (charts follow live/admin changes). */
export function useHistory<T>(url: string | null, refreshMs = 4000): HistoryResult<T> {
  const [state, setState] = useState<HistoryResult<T>>({ data: null, loading: true, error: null })
  const version = useStore((s) => s.snap?.version ?? 0)
  const lastFetch = useRef(0)
  const urlRef = useRef(url)

  useEffect(() => {
    urlRef.current = url
    if (!url) return
    let cancelled = false
    setState((s) => ({ ...s, loading: true }))
    api
      .get<T>(url)
      .then((d) => !cancelled && setState({ data: d, loading: false, error: null }))
      .catch((e) => !cancelled && setState({ data: null, loading: false, error: String(e.message || e) }))
    lastFetch.current = Date.now()
    return () => {
      cancelled = true
    }
  }, [url])

  useEffect(() => {
    if (!url || Date.now() - lastFetch.current < refreshMs) return
    lastFetch.current = Date.now()
    api
      .get<T>(url)
      .then((d) => urlRef.current === url && setState({ data: d, loading: false, error: null }))
      .catch(() => undefined)
  }, [version, url, refreshMs])

  return state
}

export interface SeriesDef {
  key: string
  name: string
  color?: string
  type?: 'line' | 'area' | 'bar'
  unit?: string
  axis?: 'left' | 'right'
  stack?: string
  dashed?: boolean
}

export function TimeChart({ data, series, range, height = 240, yDomain, yRightDomain, bands, refLines, unit, empty }: {
  data: Record<string, number>[]
  series: SeriesDef[]
  range: Range | 'forecast'
  height?: number
  yDomain?: [number | 'auto', number | 'auto']
  yRightDomain?: [number | 'auto', number | 'auto']
  bands?: { y1: number; y2: number; color: string; label?: string }[]
  refLines?: { y: number; label: string; color: string }[]
  unit?: string
  empty?: string
}) {
  const dark = usePrefs((s) => s.dark)
  const c = dark
    ? { grid: '#26302c', axis: '#3b4642', tick: '#9ba7a1', tipBg: '#161b19', tipBorder: '#3b4642', tipText: '#f1f4f2', band: '#24503a' }
    : { grid: '#eef0f2', axis: '#d1d5db', tick: '#6b7280', tipBg: '#ffffff', tipBorder: '#e5e7eb', tipText: '#111827', band: '' }
  series = series.map((s) => ({ ...s, name: t(s.name) }))
  if (!data.length) {
    return (
      <div className="flex items-center justify-center text-sm text-gray-500" style={{ height }}>
        {_tx(empty ?? 'No data recorded for this period yet.')}
      </div>
    )
  }
  const tick = (ts: number) => (range === '7d' || range === '30d' ? fmtDay(ts) : range === 'forecast' ? fmtDateTime(ts) : fmtTime(ts))
  const hasRight = series.some((s) => s.axis === 'right')
  return (
    <ResponsiveContainer width="100%" height={height}>
      <ComposedChart data={data} margin={{ top: 6, right: hasRight ? 4 : 12, bottom: 0, left: -8 }}>
        <CartesianGrid stroke={c.grid} vertical={false} />
        <XAxis dataKey="ts" tickFormatter={tick} tick={{ fontSize: 11, fill: c.tick }} minTickGap={36} stroke={c.axis} />
        <YAxis yAxisId="left" domain={yDomain ?? ['auto', 'auto']} tick={{ fontSize: 11, fill: c.tick }} stroke={c.axis} width={unit ? 52 : 44} unit={unit} tickFormatter={compactTick} />
        {_tx(hasRight && <YAxis yAxisId="right" orientation="right" domain={yRightDomain ?? ['auto', 'auto']} tick={{ fontSize: 11, fill: c.tick }} stroke={c.axis} width={40} tickFormatter={compactTick} />)}
        {bands?.map((b, i) => (
          <ReferenceArea key={i} yAxisId="left" y1={b.y1} y2={b.y2} fill={c.band || b.color} fillOpacity={0.35} ifOverflow="hidden" />
        ))}
        {refLines?.map((r, i) => (
          <ReferenceLine key={i} yAxisId="left" y={r.y} stroke={r.color} strokeDasharray="4 3" label={{ value: t(r.label), fontSize: 10, fill: r.color, position: 'insideTopRight' }} />
        ))}
        <Tooltip
          labelFormatter={(ts) => fmtDateTime(Number(ts))}
          formatter={(v, name) => {
            const s = series.find((x) => x.name === name)
            return [typeof v === 'number' ? `${v.toLocaleString(locale(), { maximumFractionDigits: 2 })}${s?.unit ? ' ' + s.unit : ''}` : String(v), name]
          }}
          contentStyle={{ fontSize: 12, borderRadius: 6, borderColor: c.tipBorder, background: c.tipBg, color: c.tipText }}
          labelStyle={{ color: c.tipText }}
        />
        {series.length > 1 && <Legend wrapperStyle={{ fontSize: 11 }} iconSize={8} />}
        {series.map((s, i) => {
          const color = s.color ?? seriesColor(s.key, i)
          const common = { dataKey: s.key, name: s.name, yAxisId: s.axis ?? 'left', isAnimationActive: false }
          if (s.type === 'bar') return <Bar key={s.key} {...common} fill={color} stackId={s.stack} maxBarSize={18} />
          if (s.type === 'area')
            return <Area key={s.key} {...common} type="monotone" stroke={color} fill={color} fillOpacity={0.12} strokeWidth={1.6} dot={false} connectNulls />
          return <Line key={s.key} {...common} type="monotone" stroke={color} strokeWidth={1.6} dot={false} connectNulls strokeDasharray={s.dashed ? '4 3' : undefined} />
        })}
      </ComposedChart>
    </ResponsiveContainer>
  )
}
