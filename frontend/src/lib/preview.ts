// Read-only preview build (VITE_PREVIEW=1): the same interface, served without the backend.
// Every GET is answered from data captured from the running demo server (preview-data.json);
// actions that would change something are refused with a clear message, never faked.

export const PREVIEW = import.meta.env.VITE_PREVIEW === '1'

export const PREVIEW_REFUSAL = 'This is a read-only preview. Controls, faults and reports work in the running app (see the README).'

type Data = Record<string, unknown>
let data: Promise<Data> | null = null

function load(): Promise<Data> {
  data ??= fetch('preview-data.json').then((r) => {
    if (!r.ok) throw new Error(`preview data: HTTP ${r.status}`)
    return r.json() as Promise<Data>
  })
  return data
}

/** URL with its query parameters sorted, so lookups do not depend on parameter order. */
export function dataKey(url: string): string {
  const u = new URL(url, 'http://preview')
  const params = [...u.searchParams.entries()].sort(([a], [b]) => a.localeCompare(b))
  return u.pathname + (params.length ? '?' + new URLSearchParams(params).toString() : '')
}

interface AlertLike {
  status: string
  severity: string
  zone_id: string | null
  title: string
  description: string
  device_ids: string[]
  created_at: number
}

function filterAlerts(all: AlertLike[], p: URLSearchParams): AlertLike[] {
  const status = p.get('status')
  const q = p.get('q')?.toLowerCase()
  const since = Number(p.get('since') ?? 0)
  const until = Number(p.get('until') ?? Infinity)
  return all
    .filter((a) => !status || (status === 'open' ? a.status !== 'resolved' : a.status === status))
    .filter((a) => !p.get('severity') || a.severity === p.get('severity'))
    .filter((a) => !p.get('zone_id') || a.zone_id === p.get('zone_id'))
    .filter((a) => a.created_at >= since && a.created_at <= until)
    .filter((a) => !q || `${a.title} ${a.description} ${a.device_ids.join(' ')}`.toLowerCase().includes(q))
    .slice(0, Number(p.get('limit') ?? 200))
}

export async function previewGet<T>(url: string): Promise<T> {
  const d = await load()
  const key = dataKey(url)
  if (key in d) return d[key] as T
  const u = new URL(url, 'http://preview')
  if (u.pathname === '/api/alerts') return filterAlerts(d['/api/alerts?limit=2000'] as AlertLike[], u.searchParams) as T
  if (u.pathname.startsWith('/api/history/')) {
    // ranges that were not captured fall back to the 24-hour series
    u.searchParams.set('range', '24h')
    const k24 = dataKey(u.pathname + '?' + u.searchParams.toString())
    if (k24 in d) return d[k24] as T
    return { points: [] } as T
  }
  if (u.pathname === '/api/events') return [] as T
  throw new Error('Not included in this preview.')
}

// ------------------------------------------------------------------ hash routes
// The artifact viewer passes only a plain #name, so each page maps to one name.
const ROUTES: [string, string][] = [
  ['/', 'overview'],
  ['/monitoring', 'monitoring'],
  ['/zones', 'zones'],
  ['/equipment', 'equipment'],
  ['/map', 'map'],
  ['/weather', 'weather'],
  ['/alerts', 'alerts'],
  ['/reports', 'reports'],
  ['/schedules', 'schedules'],
  ['/admin', 'admin'],
  ['/settings', 'app-settings'],
]

export function hashFor(path: string): string {
  const zone = /^\/zones\/([A-Za-z0-9-]+)$/.exec(path)
  if (zone) return 'zone-' + zone[1]
  return ROUTES.find(([p]) => p === path)?.[1] ?? 'overview'
}

export function pathFor(hash: string): string {
  const name = hash.replace(/^#/, '')
  if (name.startsWith('zone-')) return '/zones/' + name.slice(5)
  return ROUTES.find(([, n]) => n === name)?.[0] ?? '/'
}
