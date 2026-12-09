// Map geometry shared by the setup wizard and the map page.
// Farms set up on a real map keep a geo origin (lat/lng of the local 0,0 point); inside the app
// positions stay in local metres (x east, y north), exactly like the backend (app/farmsetup.py).

export type XY = [number, number]
export type LatLng = { lat: number; lng: number }

const M_PER_DEG_LAT = 110_574
const M_PER_DEG_LNG_EQ = 111_320

export function toLocal(p: LatLng, origin: LatLng): XY {
  const x = (p.lng - origin.lng) * M_PER_DEG_LNG_EQ * Math.cos((origin.lat * Math.PI) / 180)
  const y = (p.lat - origin.lat) * M_PER_DEG_LAT
  return [x, y]
}

export function toGeo([x, y]: XY, origin: LatLng): LatLng {
  return {
    lat: origin.lat + y / M_PER_DEG_LAT,
    lng: origin.lng + x / (M_PER_DEG_LNG_EQ * Math.cos((origin.lat * Math.PI) / 180)),
  }
}

/** Shoelace area of a polygon in local metres, in hectares. */
export function areaHa(poly: XY[]): number {
  let a = 0
  for (let i = 0; i < poly.length; i++) {
    const [x1, y1] = poly[i]
    const [x2, y2] = poly[(i + 1) % poly.length]
    a += x1 * y2 - x2 * y1
  }
  return Math.abs(a) / 2 / 10_000
}

export function areaHaGeo(poly: LatLng[]): number {
  if (poly.length < 3) return 0
  const o = poly[0]
  return areaHa(poly.map((p) => toLocal(p, o)))
}

export function centroid(poly: XY[]): XY {
  // area-weighted centroid; falls back to the vertex mean for degenerate shapes
  let a = 0
  let cx = 0
  let cy = 0
  for (let i = 0; i < poly.length; i++) {
    const [x1, y1] = poly[i]
    const [x2, y2] = poly[(i + 1) % poly.length]
    const f = x1 * y2 - x2 * y1
    a += f
    cx += (x1 + x2) * f
    cy += (y1 + y2) * f
  }
  if (Math.abs(a) < 1e-9) return [poly.reduce((s, p) => s + p[0], 0) / poly.length, poly.reduce((s, p) => s + p[1], 0) / poly.length]
  return [cx / (3 * a), cy / (3 * a)]
}

export function inPolygon([x, y]: XY, poly: XY[]): boolean {
  let inside = false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i]
    const [xj, yj] = poly[j]
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi || 1e-12) + xi) inside = !inside
  }
  return inside
}

export function bbox(poly: XY[]): { minX: number; minY: number; maxX: number; maxY: number } {
  return {
    minX: Math.min(...poly.map((p) => p[0])),
    minY: Math.min(...poly.map((p) => p[1])),
    maxX: Math.max(...poly.map((p) => p[0])),
    maxY: Math.max(...poly.map((p) => p[1])),
  }
}

/** A point inside `poly` near `target` (searches a small grid when the target falls outside). */
export function pointInside(poly: XY[], target: XY, avoid: XY[][] = []): XY {
  const ok = (p: XY) => inPolygon(p, poly) && !avoid.some((a) => inPolygon(p, a))
  if (ok(target)) return target
  const b = bbox(poly)
  const step = Math.max(2, Math.min(b.maxX - b.minX, b.maxY - b.minY) / 24)
  let best: XY | null = null
  let bestD = Infinity
  for (let x = b.minX + step / 2; x < b.maxX; x += step)
    for (let y = b.minY + step / 2; y < b.maxY; y += step) {
      const p: XY = [x, y]
      if (!ok(p)) continue
      const d = (x - target[0]) ** 2 + (y - target[1]) ** 2
      if (d < bestD) {
        bestD = d
        best = p
      }
    }
  return best ?? centroid(poly)
}

export function fmtArea(ha: number): string {
  return ha >= 1 ? `${ha.toFixed(2)} ha` : `${Math.round(ha * 10_000).toLocaleString()} m²`
}
