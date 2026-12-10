// Google Earth files: read KML/KMZ (shapes and placemarks drawn in Google Earth) and write a farm
// back out as KML so it opens in Google Earth.
import { unzipSync, strFromU8 } from 'fflate'
import type { LatLng } from './geo'
import type { DeviceType } from './types'

export interface KmlFeature {
  id: string
  name: string
  folder: string
  kind: 'polygon' | 'point' | 'line'
  coords: LatLng[]
}

const MAX_BYTES = 20 * 1024 * 1024

function parseCoords(text: string): LatLng[] {
  const out: LatLng[] = []
  for (const tuple of text.trim().split(/\s+/)) {
    const [lng, lat] = tuple.split(',').map(Number)
    if (Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) out.push({ lat, lng })
  }
  return out
}

function openRing(pts: LatLng[]): LatLng[] {
  if (pts.length > 1) {
    const a = pts[0]
    const b = pts[pts.length - 1]
    if (Math.abs(a.lat - b.lat) < 1e-9 && Math.abs(a.lng - b.lng) < 1e-9) return pts.slice(0, -1)
  }
  return pts
}

const byTag = (el: Element | Document, tag: string): Element[] => Array.from(el.getElementsByTagNameNS('*', tag))
const childText = (el: Element, tag: string): string => {
  for (const c of Array.from(el.children)) if (c.localName === tag) return (c.textContent ?? '').trim()
  return ''
}

/** Read a .kml or .kmz file into polygons, points and lines. */
export async function readGoogleEarthFile(file: File): Promise<KmlFeature[]> {
  if (file.size > MAX_BYTES) throw new Error('The file is larger than 20 MB.')
  const buf = new Uint8Array(await file.arrayBuffer())
  let text: string
  if (buf[0] === 0x50 && buf[1] === 0x4b) {
    // KMZ: a zip with doc.kml (or another .kml) inside
    const files = unzipSync(buf, { filter: (f) => f.name.toLowerCase().endsWith('.kml') })
    const names = Object.keys(files)
    const main = names.find((n) => n.toLowerCase() === 'doc.kml') ?? names[0]
    if (!main) throw new Error('This KMZ file has no KML inside.')
    text = strFromU8(files[main])
  } else {
    text = new TextDecoder().decode(buf)
  }
  return parseKml(text)
}

export function parseKml(text: string): KmlFeature[] {
  const doc = new DOMParser().parseFromString(text, 'application/xml')
  if (doc.getElementsByTagName('parsererror').length || !doc.documentElement || doc.documentElement.localName !== 'kml')
    throw new Error('This is not a KML file from Google Earth.')
  const out: KmlFeature[] = []
  let n = 0
  for (const pm of byTag(doc, 'Placemark')) {
    const name = childText(pm, 'name') || ''
    const folders: string[] = []
    for (let p = pm.parentElement; p; p = p.parentElement) if (p.localName === 'Folder') folders.unshift(childText(p, 'name'))
    const folder = folders.filter(Boolean).join(' / ')
    const polys = byTag(pm, 'Polygon')
    polys.forEach((poly, i) => {
      const outer = byTag(poly, 'outerBoundaryIs')[0] ?? poly
      const ring = byTag(outer, 'coordinates')[0]
      const coords = openRing(parseCoords(ring?.textContent ?? ''))
      if (coords.length >= 3) out.push({ id: `f${n++}`, name: polys.length > 1 ? `${name} (${i + 1})` : name, folder, kind: 'polygon', coords })
    })
    for (const pt of byTag(pm, 'Point')) {
      const coords = parseCoords(byTag(pt, 'coordinates')[0]?.textContent ?? '').slice(0, 1)
      if (coords.length) out.push({ id: `f${n++}`, name, folder, kind: 'point', coords })
    }
    for (const ls of byTag(pm, 'LineString')) {
      const coords = parseCoords(byTag(ls, 'coordinates')[0]?.textContent ?? '')
      if (coords.length >= 2) {
        // a closed line drawn around a field is a shape too
        const closed = coords.length >= 4 && openRing(coords).length === coords.length - 1
        out.push({ id: `f${n++}`, name, folder, kind: closed ? 'polygon' : 'line', coords: closed ? openRing(coords) : coords })
      }
    }
  }
  return out
}

// ---------------------------------------------------------------------- guessing roles
export const fold = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()

const DEVICE_WORDS: [RegExp, DeviceType][] = [
  [/valve|βαν|ηλεκτροβαν|βανα|στροφιγγ/, 'valve'],
  [/pump|αντλι|γεωτρησ|borehole|well\b|πηγαδι/, 'pump'],
  [/tank|δεξαμεν|ντεποζιτ|στερνα|reservoir/, 'tank'],
  [/moist|soil|υγρασια εδαφ|εδαφ|tensio|watermark/, 'soil_moisture_sensor'],
  [/temp|θερμοκρ/, 'temperature_sensor'],
  [/humid|υγρασια αερα|υγρομ/, 'humidity_sensor'],
  [/flow|παροχ|υδρομετρ|ρολοι|μετρητ/, 'flow_meter'],
  [/pressure|πιεσ|μανομετρ/, 'pressure_sensor'],
  [/weather|μετεωρ|καιρ|σταθμ/, 'weather_station'],
  [/gateway|πυλη|router|lora|meshlium/, 'gateway'],
]

export function guessDevice(name: string): DeviceType | null {
  const s = fold(name)
  return DEVICE_WORDS.find(([re]) => re.test(s))?.[1] ?? null
}

const BOUNDARY_WORDS = /boundary|outline|farm|property|ορια|οριο|κτημα|αγροκτημα|ιδιοκτησια|περιμετρ/

function ringArea(p: LatLng[]): number {
  let a = 0
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) a += (p[j].lng + p[i].lng) * (p[j].lat - p[i].lat)
  return Math.abs(a / 2)
}

function contains(poly: LatLng[], q: LatLng): boolean {
  let inside = false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i]
    const b = poly[j]
    if (a.lat > q.lat !== b.lat > q.lat && q.lng < ((b.lng - a.lng) * (q.lat - a.lat)) / (b.lat - a.lat) + a.lng) inside = !inside
  }
  return inside
}

/** The polygon that is most likely the farm boundary: named so, or the largest one holding the others. */
export function guessBoundary(polys: KmlFeature[]): string | null {
  const named = polys.find((p) => BOUNDARY_WORDS.test(fold(p.name)) || BOUNDARY_WORDS.test(fold(p.folder)))
  if (named) return named.id
  if (polys.length < 2) return polys.length === 1 ? polys[0].id : null
  const big = [...polys].sort((a, b) => ringArea(b.coords) - ringArea(a.coords))[0]
  const others = polys.filter((p) => p.id !== big.id)
  return others.every((o) => o.coords.every((c) => contains(big.coords, c))) ? big.id : null
}

export function guessCrop(name: string, crops: { id: string; name: string; greek?: string }[]): string | null {
  const s = fold(name)
  const words: Record<string, RegExp> = {
    olives: /olive|ελι[αεης]|ελαιων/,
    grapes: /grape|vine|αμπελ|σταφυλ/,
    citrus: /citrus|orange|lemon|πορτοκαλ|λεμον|εσπεριδ|μανταριν/,
    tomatoes: /tomat|ντοματ/,
    potatoes: /potat|πατατ/,
    peppers: /pepper|πιπερι/,
    lettuce: /lettuce|μαρουλ|σαλατ/,
  }
  for (const c of crops) {
    if (words[c.id]?.test(s)) return c.id
    const stem = fold(c.name).slice(0, 5)
    const gstem = c.greek ? fold(c.greek).slice(0, 5) : ''
    if ((stem.length >= 4 && s.includes(stem)) || (gstem.length >= 4 && s.includes(gstem))) return c.id
  }
  return null
}

export const isGreenhouse = (name: string) => /greenhouse|θερμοκηπ|tunnel|τουνελ/.test(fold(name))

// ---------------------------------------------------------------------- writing KML
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const coordText = (pts: LatLng[], close: boolean) =>
  [...pts, ...(close && pts.length ? [pts[0]] : [])].map((p) => `${p.lng.toFixed(7)},${p.lat.toFixed(7)},0`).join(' ')

export interface KmlFarm {
  name: string
  boundary: LatLng[]
  zones: { name: string; crop: string; polygon: LatLng[] }[]
  devices: { id: string; name: string; type: string; source: string; at: LatLng }[]
}

/** A KML document of the farm: boundary, zones and equipment, styled for Google Earth. */
export function farmToKml(f: KmlFarm): string {
  const poly = (name: string, style: string, pts: LatLng[], desc = '') =>
    `<Placemark><name>${esc(name)}</name>${desc ? `<description>${esc(desc)}</description>` : ''}<styleUrl>#${style}</styleUrl><Polygon><outerBoundaryIs><LinearRing><coordinates>${coordText(pts, true)}</coordinates></LinearRing></outerBoundaryIs></Polygon></Placemark>`
  const point = (name: string, style: string, p: LatLng, desc: string) =>
    `<Placemark><name>${esc(name)}</name><description>${esc(desc)}</description><styleUrl>#${style}</styleUrl><Point><coordinates>${coordText([p], false)}</coordinates></Point></Placemark>`
  return `<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2">
<Document>
<name>${esc(f.name)}</name>
<Style id="boundary"><LineStyle><color>ff24bffb</color><width>3</width></LineStyle><PolyStyle><fill>0</fill></PolyStyle></Style>
<Style id="zone"><LineStyle><color>ff5ec522</color><width>2</width></LineStyle><PolyStyle><color>4d5ec522</color></PolyStyle></Style>
<Style id="real"><IconStyle><color>ff76730f</color><Icon><href>http://maps.google.com/mapfiles/kml/shapes/placemark_circle.png</href></Icon></IconStyle></Style>
<Style id="simulated"><IconStyle><color>ffed3a7c</color><Icon><href>http://maps.google.com/mapfiles/kml/shapes/placemark_circle.png</href></Icon></IconStyle></Style>
${f.boundary.length >= 3 ? poly(`${f.name} — boundary`, 'boundary', f.boundary) : ''}
<Folder><name>Zones</name>
${f.zones.map((z) => poly(z.name, 'zone', z.polygon, z.crop)).join('\n')}
</Folder>
<Folder><name>Equipment</name>
${f.devices.map((d) => point(`${d.id} ${d.name}`.trim(), d.source === 'external' ? 'real' : 'simulated', d.at, `${d.type} (${d.source === 'external' ? 'real device' : 'simulated'})`)).join('\n')}
</Folder>
</Document>
</kml>
`
}

const GREEK: Record<string, string> = {
  α: 'a', β: 'v', γ: 'g', δ: 'd', ε: 'e', ζ: 'z', η: 'i', θ: 'th', ι: 'i', κ: 'k', λ: 'l', μ: 'm', ν: 'n', ξ: 'x', ο: 'o', π: 'p',
  ρ: 'r', σ: 's', ς: 's', τ: 't', υ: 'y', φ: 'f', χ: 'ch', ψ: 'ps', ω: 'o',
}

/** A plain Latin file name (some browsers drop non-Latin download names). */
export function fileSafe(name: string, fallback = 'farm'): string {
  const latin = Array.from(fold(name)).map((c) => GREEK[c] ?? c).join('')
  return latin.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || fallback
}

export function downloadText(name: string, text: string, type = 'application/vnd.google-earth.kml+xml') {
  const url = URL.createObjectURL(new Blob([text], { type }))
  const a = document.createElement('a')
  a.href = url
  a.download = name
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 2000)
}
