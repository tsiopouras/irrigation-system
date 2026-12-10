// Sentinel-2 NDVI for a farm, read straight from the public archive in the browser.
// Scenes come from Element 84's Earth Search STAC API; the red (B04) and near-infrared (B08) bands
// and the scene classification (SCL, used to mask clouds) are Cloud-Optimised GeoTIFFs in the
// public sentinel-cogs bucket, so only the few kilobytes covering the farm are downloaded.
import { fromUrl, type GeoTIFF } from 'geotiff'
import proj4 from 'proj4'
import { inPolygon, toLocal, type LatLng, type XY } from './geo'

const STAC = 'https://earth-search.aws.element84.com/v1/search'
const MAX_PIXELS = 1_000_000 // ~10 km × 10 km at 10 m

export interface Scene {
  id: string
  date: number // unix seconds
  cloud: number // cloud cover of the whole tile, %
  satellite: string
  epsg: number
  red: Band
  nir: Band
  scl: Band
}
interface Band {
  href: string
  transform: number[] // [xres, 0, x0, 0, -yres, y0]
  shape: [number, number]
  scale: number
  offset: number
}

export interface ZoneShape {
  id: string
  polygon: XY[] // local metres
}

export interface ZoneStats {
  mean: number
  p10: number
  min: number
  max: number
  valid_pct: number
  pixels: number
  weak_pct: number
}

export interface NdviResult {
  scene: Scene
  /** Image over the farm's lat/lng box, coloured by NDVI (transparent outside the farm and under clouds). */
  image: string
  bounds: [[number, number], [number, number]]
  cloud_pct: number // share of the farm under clouds or shadows
  farm_mean: number | null
  zones: Record<string, ZoneStats>
}

const BAD_SCL = new Set([0, 1, 3, 8, 9, 10, 11]) // no data, saturated, cloud shadow, clouds, cirrus, snow

function band(a: Record<string, unknown>, offsetApplied = false): Band {
  const rb = (a['raster:bands'] as { scale?: number; offset?: number }[] | undefined)?.[0] ?? {}
  return {
    href: String(a.href),
    transform: a['proj:transform'] as number[],
    shape: a['proj:shape'] as [number, number],
    scale: rb.scale ?? 1,
    offset: offsetApplied ? 0 : rb.offset ?? 0,
  }
}

function utm(epsg: number): string {
  const zone = epsg % 100
  const south = Math.floor(epsg / 100) === 327
  return `+proj=utm +zone=${zone}${south ? ' +south' : ''} +datum=WGS84 +units=m +no_defs`
}

function ringContains(ring: number[][], lng: number, lat: number): boolean {
  let inside = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i]
    const [xj, yj] = ring[j]
    if (yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside
  }
  return inside
}

function footprintContains(geom: { type: string; coordinates: number[][][] | number[][][][] }, pts: LatLng[]): boolean {
  const polys = (geom.type === 'Polygon' ? [geom.coordinates] : geom.coordinates) as number[][][][]
  return pts.every((p) => polys.some((poly) => ringContains(poly[0], p.lng, p.lat)))
}

/** Clear-enough Sentinel-2 passes over the farm, newest first (one per day). */
export async function searchScenes(boundary: LatLng[], days = 120, maxCloud = 60, signal?: AbortSignal): Promise<Scene[]> {
  const lats = boundary.map((p) => p.lat)
  const lngs = boundary.map((p) => p.lng)
  const bbox = [Math.min(...lngs), Math.min(...lats), Math.max(...lngs), Math.max(...lats)]
  const end = new Date()
  const start = new Date(end.getTime() - days * 86400_000)
  const res = await fetch(STAC, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    signal,
    body: JSON.stringify({
      collections: ['sentinel-2-l2a'],
      bbox,
      datetime: `${start.toISOString()}/${end.toISOString()}`,
      limit: 100,
      query: { 'eo:cloud_cover': { lt: maxCloud } },
      sortby: [{ field: 'properties.datetime', direction: 'desc' }],
      fields: { include: ['id', 'geometry', 'properties.datetime', 'properties.eo:cloud_cover', 'properties.platform', 'properties.proj:epsg', 'properties.proj:code', 'properties.earthsearch:boa_offset_applied', 'assets.red', 'assets.nir', 'assets.scl'] },
    }),
  })
  if (!res.ok) throw new Error(`Satellite search failed (${res.status})`)
  const data = (await res.json()) as { features: { id: string; geometry: never; properties: Record<string, unknown>; assets: Record<string, Record<string, unknown>> }[] }
  const corners = [
    { lat: bbox[1], lng: bbox[0] },
    { lat: bbox[1], lng: bbox[2] },
    { lat: bbox[3], lng: bbox[0] },
    { lat: bbox[3], lng: bbox[2] },
  ]
  const byDay = new Map<string, Scene>()
  for (const f of data.features) {
    if (!f.assets?.red || !f.assets?.nir || !f.assets?.scl) continue
    if (!footprintContains(f.geometry, corners)) continue // the farm crosses this tile's edge
    const p = f.properties
    const epsg = Number(p['proj:epsg'] ?? String(p['proj:code'] ?? '').replace('EPSG:', ''))
    if (!epsg) continue
    // Earth Search has already removed the +1000 offset of processing baseline 04.00+ when this
    // flag is set (the raster:bands offset is still listed, but must not be applied again)
    const harmonised = p['earthsearch:boa_offset_applied'] === true
    const date = Date.parse(String(p.datetime)) / 1000
    const day = String(p.datetime).slice(0, 10)
    const s: Scene = {
      id: f.id,
      date,
      cloud: Number(p['eo:cloud_cover'] ?? 0),
      satellite: String(p.platform ?? '').replace('sentinel-', 'Sentinel-').toUpperCase().replace('SENTINEL', 'Sentinel'),
      epsg,
      red: band(f.assets.red, harmonised),
      nir: band(f.assets.nir, harmonised),
      scl: band(f.assets.scl),
    }
    const prev = byDay.get(day)
    if (!prev || s.cloud < prev.cloud) byDay.set(day, s)
  }
  return [...byDay.values()].sort((a, b) => b.date - a.date)
}

const tiffs = new Map<string, Promise<GeoTIFF>>()
function open(href: string): Promise<GeoTIFF> {
  let t = tiffs.get(href)
  if (!t) {
    t = fromUrl(href, { allowFullFile: false })
    t.catch(() => tiffs.delete(href))
    tiffs.set(href, t)
    if (tiffs.size > 12) tiffs.delete(tiffs.keys().next().value as string)
  }
  return t
}

async function readWindow(b: Band, x0: number, y0: number, x1: number, y1: number, signal?: AbortSignal) {
  const tiff = await open(b.href)
  const img = await tiff.getImage()
  const r = (await img.readRasters({ window: [x0, y0, x1, y1], samples: [0], interleave: true, signal })) as unknown as ArrayLike<number>
  return r
}

/** NDVI colour scale: brown (bare) → yellow → light green → dark green (dense, healthy). */
export const NDVI_STOPS: [number, [number, number, number]][] = [
  [-0.1, [120, 72, 36]],
  [0.15, [191, 145, 76]],
  [0.3, [235, 214, 96]],
  [0.45, [166, 206, 87]],
  [0.6, [76, 160, 64]],
  [0.8, [20, 98, 42]],
]

export function ndviColor(v: number): [number, number, number] {
  if (v <= NDVI_STOPS[0][0]) return NDVI_STOPS[0][1]
  for (let i = 1; i < NDVI_STOPS.length; i++) {
    const [v1, c1] = NDVI_STOPS[i]
    const [v0, c0] = NDVI_STOPS[i - 1]
    if (v <= v1) {
      const t = (v - v0) / (v1 - v0)
      return [0, 1, 2].map((k) => Math.round(c0[k] + (c1[k] - c0[k]) * t)) as [number, number, number]
    }
  }
  return NDVI_STOPS[NDVI_STOPS.length - 1][1]
}

function quantile(sorted: number[], q: number): number {
  if (!sorted.length) return NaN
  const i = Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))))
  return sorted[i]
}

const r3 = (v: number) => Math.round(v * 1000) / 1000

/** Read the bands over the farm and work out NDVI per zone. */
export async function analyse(scene: Scene, origin: LatLng, boundary: XY[], zones: ZoneShape[], signal?: AbortSignal): Promise<NdviResult> {
  const toGeo = ([x, y]: XY): LatLng => ({
    lat: origin.lat + y / 110_574,
    lng: origin.lng + x / (111_320 * Math.cos((origin.lat * Math.PI) / 180)),
  })
  const shapeLL = (boundary.length > 2 ? boundary : zones.flatMap((z) => z.polygon)).map(toGeo)
  const fwd = proj4('EPSG:4326', utm(scene.epsg))
  const pts = shapeLL.map((p) => fwd.forward([p.lng, p.lat]) as [number, number])
  const [rx, , ox, , ry, oy] = scene.red.transform // ry is negative
  const minE = Math.min(...pts.map((p) => p[0])) - 20
  const maxE = Math.max(...pts.map((p) => p[0])) + 20
  const minN = Math.min(...pts.map((p) => p[1])) - 20
  const maxN = Math.max(...pts.map((p) => p[1])) + 20
  const x0 = Math.max(0, Math.floor((minE - ox) / rx))
  const x1 = Math.min(scene.red.shape[1], Math.ceil((maxE - ox) / rx))
  const y0 = Math.max(0, Math.floor((maxN - oy) / ry))
  const y1 = Math.min(scene.red.shape[0], Math.ceil((minN - oy) / ry))
  const w = x1 - x0
  const h = y1 - y0
  if (w <= 0 || h <= 0) throw new Error('The farm is outside this satellite image.')
  if (w * h > MAX_PIXELS) throw new Error('The farm is too large for a single analysis (over 100 km²).')
  // SCL is at 20 m: its window covers the same ground
  const [sx, , sox, , sy, soy] = scene.scl.transform
  const sx0 = Math.floor((ox + x0 * rx - sox) / sx)
  const sy0 = Math.floor((oy + y0 * ry - soy) / sy)
  const sx1 = Math.ceil((ox + x1 * rx - sox) / sx)
  const sy1 = Math.ceil((oy + y1 * ry - soy) / sy)
  const [red, nir, scl] = await Promise.all([
    readWindow(scene.red, x0, y0, x1, y1, signal),
    readWindow(scene.nir, x0, y0, x1, y1, signal),
    readWindow(scene.scl, sx0, sy0, sx1, sy1, signal),
  ])
  const sw = sx1 - sx0

  // NDVI per 10 m pixel, NaN where cloudy or without data
  const ndvi = new Float32Array(w * h)
  const inv = proj4(utm(scene.epsg), 'EPSG:4326')
  const farmXY = boundary.length > 2 ? boundary : null
  const zoneVals: Record<string, number[]> = Object.fromEntries(zones.map((z) => [z.id, []]))
  const zoneTotal: Record<string, number> = Object.fromEntries(zones.map((z) => [z.id, 0]))
  const farmVals: number[] = []
  let farmTotal = 0
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      const k = j * w + i
      const e = ox + (x0 + i + 0.5) * rx
      const n = oy + (y0 + j + 0.5) * ry
      const s = scl[Math.floor((n - (soy + sy0 * sy)) / sy) * sw + Math.floor((e - (sox + sx0 * sx)) / sx)]
      const rr = red[k]
      const nn = nir[k]
      let v = NaN
      if (rr && nn && !BAD_SCL.has(s)) {
        const R = rr * scene.red.scale + scene.red.offset
        const N = nn * scene.nir.scale + scene.nir.offset
        // dark surfaces (water) can come out slightly negative after the offset: floor them
        const n2 = Math.max(N, 0.001)
        const r2 = Math.max(R, 0.001)
        v = Math.max(-1, Math.min(1, (n2 - r2) / (n2 + r2)))
      }
      ndvi[k] = v
      const [lng, lat] = inv.forward([e, n]) as [number, number]
      const p = toLocal({ lat, lng }, origin)
      if (farmXY ? inPolygon(p, farmXY) : zones.some((z) => inPolygon(p, z.polygon))) {
        farmTotal++
        if (!Number.isNaN(v)) farmVals.push(v)
      }
      for (const z of zones) {
        if (inPolygon(p, z.polygon)) {
          zoneTotal[z.id]++
          if (!Number.isNaN(v)) zoneVals[z.id].push(v)
        }
      }
    }
  }

  const zonesOut: Record<string, ZoneStats> = {}
  for (const z of zones) {
    const vals = zoneVals[z.id].sort((a, b) => a - b)
    if (!zoneTotal[z.id]) continue // smaller than one pixel
    const mean = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : NaN
    if (!vals.length) {
      zonesOut[z.id] = { mean: 0, p10: 0, min: 0, max: 0, valid_pct: 0, pixels: zoneTotal[z.id], weak_pct: 0 }
      continue
    }
    zonesOut[z.id] = {
      mean: r3(mean),
      p10: r3(quantile(vals, 0.1)),
      min: r3(vals[0]),
      max: r3(vals[vals.length - 1]),
      valid_pct: Math.round((vals.length / zoneTotal[z.id]) * 1000) / 10,
      pixels: zoneTotal[z.id],
      weak_pct: Math.round((vals.filter((x) => x < mean - 0.15).length / vals.length) * 1000) / 10,
    }
  }

  // Picture in lat/lng (the map's own grid), sampled from the UTM pixels
  const lats = shapeLL.map((p) => p.lat)
  const lngs = shapeLL.map((p) => p.lng)
  const pad = 0.0002
  const south = Math.min(...lats) - pad
  const north = Math.max(...lats) + pad
  const west = Math.min(...lngs) - pad
  const east = Math.max(...lngs) + pad
  const mx = (east - west) * 111_320 * Math.cos((origin.lat * Math.PI) / 180)
  const my = (north - south) * 110_574
  const scale = Math.min(512 / mx, 512 / my, 0.5) // at most 2 m per output pixel
  const cw = Math.max(1, Math.round(mx * scale))
  const ch = Math.max(1, Math.round(my * scale))
  const canvas = document.createElement('canvas')
  canvas.width = cw
  canvas.height = ch
  const ctx = canvas.getContext('2d')!
  const out = ctx.createImageData(cw, ch)
  for (let j = 0; j < ch; j++) {
    const lat = north - ((j + 0.5) / ch) * (north - south)
    for (let i = 0; i < cw; i++) {
      const lng = west + ((i + 0.5) / cw) * (east - west)
      const p = toLocal({ lat, lng }, origin)
      if (farmXY ? !inPolygon(p, farmXY) : !zones.some((z) => inPolygon(p, z.polygon))) continue
      const [e, n] = fwd.forward([lng, lat]) as [number, number]
      const pi = Math.floor((e - ox) / rx) - x0
      const pj = Math.floor((n - oy) / ry) - y0
      const o = (j * cw + i) * 4
      if (pi < 0 || pj < 0 || pi >= w || pj >= h) continue
      const v = ndvi[pj * w + pi]
      if (Number.isNaN(v)) {
        out.data.set([200, 200, 210, 150], o) // cloud
      } else {
        const [r, g, b] = ndviColor(v)
        out.data.set([r, g, b, 215], o)
      }
    }
  }
  ctx.putImageData(out, 0, 0)

  const farmMean = farmVals.length ? r3(farmVals.reduce((a, b) => a + b, 0) / farmVals.length) : null
  return {
    scene,
    image: canvas.toDataURL('image/png'),
    bounds: [[south, west], [north, east]],
    cloud_pct: farmTotal ? Math.round((1 - farmVals.length / farmTotal) * 1000) / 10 : 100,
    farm_mean: farmMean,
    zones: zonesOut,
  }
}
