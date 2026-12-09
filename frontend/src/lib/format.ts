import { useStore } from './store'
import type { DeviceType, Health, Severity } from './types'

function tz(): string {
  return useStore.getState().snap?.sim.timezone || 'UTC'
}

const cache = new Map<string, Intl.DateTimeFormat>()
function fmt(opts: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = tz() + JSON.stringify(opts)
  let f = cache.get(key)
  if (!f) {
    f = new Intl.DateTimeFormat('en-GB', { ...opts, timeZone: tz() })
    cache.set(key, f)
  }
  return f
}

export const fmtTime = (ts?: number | null) => (ts ? fmt({ hour: '2-digit', minute: '2-digit' }).format(ts * 1000) : '—')
export const fmtDateTime = (ts?: number | null) =>
  ts ? fmt({ day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }).format(ts * 1000) : '—'
export const fmtDate = (ts?: number | null) => (ts ? fmt({ day: '2-digit', month: 'short', year: 'numeric' }).format(ts * 1000) : '—')
export const fmtDay = (ts: number) => fmt({ weekday: 'short', day: '2-digit', month: 'short' }).format(ts * 1000)
export const fmtWeekday = (ts: number) => fmt({ weekday: 'short' }).format(ts * 1000)
export const fmtClock = (ts: number) =>
  fmt({ weekday: 'short', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }).format(ts * 1000)

/** Local date (YYYY-MM-DD) in the farm timezone, for date inputs. */
export function isoDate(ts: number): string {
  const parts = fmt({ year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(ts * 1000)
  const get = (t: string) => parts.find((p) => p.type === t)?.value
  return `${get('year')}-${get('month')}-${get('day')}`
}

export function ago(ts: number | null | undefined, now: number): string {
  if (!ts) return 'never'
  const d = now - ts
  if (d < 0) return until(ts, now)
  if (d < 60) return 'just now'
  if (d < 3600) return `${Math.round(d / 60)} min ago`
  if (d < 86400 * 2) return `${Math.round(d / 3600)} h ago`
  return `${Math.round(d / 86400)} days ago`
}

export function until(ts: number | null | undefined, now: number): string {
  if (!ts) return '—'
  const d = ts - now
  if (d < 60) return 'now'
  if (d < 3600) return `in ${Math.round(d / 60)} min`
  if (d < 86400 * 2) return `in ${Math.round(d / 3600)} h`
  return `in ${Math.round(d / 86400)} days`
}

export function duration(seconds: number): string {
  if (seconds < 60) return `${Math.round(seconds)} s`
  if (seconds < 3600) return `${Math.round(seconds / 60)} min`
  const h = Math.floor(seconds / 3600)
  const m = Math.round((seconds % 3600) / 60)
  return m ? `${h} h ${m} min` : `${h} h`
}

export const num = (v: number | null | undefined, digits = 0) =>
  v === null || v === undefined || Number.isNaN(v) ? '—' : v.toLocaleString('en-GB', { maximumFractionDigits: digits, minimumFractionDigits: digits })

export function litres(v: number | null | undefined): string {
  if (v === null || v === undefined) return '—'
  if (Math.abs(v) >= 100000) return `${(v / 1000).toLocaleString('en-GB', { maximumFractionDigits: 0 })} m³`
  if (Math.abs(v) >= 10000) return `${(v / 1000).toLocaleString('en-GB', { maximumFractionDigits: 1 })} m³`
  return `${Math.round(v).toLocaleString('en-GB')} L`
}

export const TYPE_LABEL: Record<DeviceType, string> = {
  valve: 'Valve',
  soil_moisture_sensor: 'Soil moisture sensor',
  temperature_sensor: 'Temperature sensor',
  humidity_sensor: 'Humidity sensor',
  flow_meter: 'Flow meter',
  pressure_sensor: 'Pressure sensor',
  pump: 'Pump',
  tank: 'Water tank',
  weather_station: 'Weather station',
  gateway: 'Gateway',
}

export const HEALTH_LABEL: Record<Health, string> = {
  ok: 'Normal',
  warning: 'Warning',
  critical: 'Critical',
  offline: 'Offline',
  unknown: 'No data',
}

export const HEALTH_MEANING: Record<Health, string> = {
  ok: 'Operating normally; readings are within their configured ranges.',
  warning: 'Needs attention soon. Something is outside its normal range or degrading.',
  critical: 'Needs attention now. Water, crops or equipment may be at risk.',
  offline: 'No data is being received. The last known values may be out of date.',
  unknown: 'No reading has been received yet.',
}

export const SEVERITY_LABEL: Record<Severity, string> = {
  info: 'Information',
  warning: 'Warning',
  critical: 'Critical',
}

/** Main reading of a device as text with unit. */
export function deviceReading(d: { type: DeviceType; unit: string | null; runtime: { readings: Record<string, unknown>; value: number | null; connection: string } }): string {
  const r = d.runtime.readings
  const v = d.runtime.value
  switch (d.type) {
    case 'valve':
      return `${r.position === 'open' ? 'Open' : r.position === 'closed' ? 'Closed' : '—'} · ${num(r.flow as number, 0)} L/min`
    case 'pump':
      return `${r.running ? 'Running' : 'Stopped'} · ${num(r.pressure as number, 2)} bar`
    case 'tank':
      return `${num(r.level as number, 0)}% full`
    case 'weather_station':
      return `${num(r.temperature as number, 1)} °C · ${num(r.humidity as number, 0)}%`
    case 'gateway':
      return `${num(r.connected_devices as number, 0)} devices connected`
    default:
      if (v === null || v === undefined) return '—'
      return `${num(v, d.type === 'pressure_sensor' ? 2 : 1)} ${d.unit ?? ''}`
  }
}

/** Midnight of a YYYY-MM-DD date in the given timezone, as unix seconds. */
export function dayStartInTz(date: string, tz: string): number {
  const utc = Date.parse(`${date}T00:00:00Z`) / 1000
  const asLocal = new Date(new Date(utc * 1000).toLocaleString('en-US', { timeZone: tz })).getTime() / 1000
  const asUtc = new Date(new Date(utc * 1000).toLocaleString('en-US', { timeZone: 'UTC' })).getTime() / 1000
  return utc - (asLocal - asUtc)
}
