// Self-contained build for sharing as an artifact (VITE_PREVIEW=1): the whole app runs in the
// browser (lib/engine.ts) and routes live in a plain #name because the artifact viewer allows only that.

export const PREVIEW = import.meta.env.VITE_PREVIEW === '1'

/** Shown where something needs the server version (for example PDF files). */
export const NEEDS_SERVER = 'This needs the server version of the app (see the README).'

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
  ['/setup', 'setup'],
  ['/water', 'water'],
  ['/crop-health', 'crop-health'],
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
