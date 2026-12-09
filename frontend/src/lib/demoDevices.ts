// "Add demo devices": a sensible starter set of simulated equipment for the zones a user drew,
// so a new farm can be tried out before any real hardware is connected.

import { centroid, inPolygon, pointInside, type XY } from './geo'
import type { DeviceType } from './types'

export interface PlanZone {
  polygon: XY[]
  environment: 'open_field' | 'greenhouse'
}
export interface PlanDevice {
  type: DeviceType
  at: XY
}

const near = (p: XY, dx: number, dy: number): XY => [p[0] + dx, p[1] + dy]

/** Devices to add (positions in local metres). Existing equipment is respected: a zone that
 * already has a valve gets no new valve, a farm that has a pump gets no second pump, etc. */
export function demoDevicePlan(boundary: XY[], zones: PlanZone[], existing: PlanDevice[]): PlanDevice[] {
  const out: PlanDevice[] = []
  const all = () => [...existing, ...out]
  const zoneOf = (p: XY) => zones.findIndex((z) => inPolygon(p, z.polygon))
  const has = (type: DeviceType, zi?: number) => all().some((d) => d.type === type && (zi === undefined || zoneOf(d.at) === zi))
  // line meters and pressure sensors count as shared only when they sit outside every zone
  const hasShared = (type: DeviceType) => all().some((d) => d.type === type && (!['flow_meter', 'pressure_sensor'].includes(type) || zoneOf(d.at) < 0))

  zones.forEach((z, zi) => {
    // spread devices over the zone, away from its centre (where the map puts the zone's label)
    const c = pointInside(z.polygon, centroid(z.polygon))
    const xs = z.polygon.map((p) => p[0])
    const ys = z.polygon.map((p) => p[1])
    const w = Math.max(...xs) - Math.min(...xs)
    const h = Math.max(...ys) - Math.min(...ys)
    const inside = (fx: number, fy: number) => pointInside(z.polygon, near(c, fx * w, fy * h))
    const gh = z.environment === 'greenhouse'
    if (!has('valve', zi)) {
      if (gh) out.push({ type: 'valve', at: inside(-0.25, -0.3) })
      else out.push({ type: 'valve', at: inside(-0.28, -0.3) }, { type: 'valve', at: inside(0.28, -0.3) })
    }
    if (!has('soil_moisture_sensor', zi)) out.push({ type: 'soil_moisture_sensor', at: inside(-0.22, 0.28) })
    if (!has('temperature_sensor', zi)) out.push({ type: 'temperature_sensor', at: inside(0.22, 0.28) })
    if (gh && !has('humidity_sensor', zi)) out.push({ type: 'humidity_sensor', at: inside(0.25, -0.3) })
  })

  // Shared equipment goes in an "equipment yard": inside the farm, outside every zone, in a short row.
  const avoid = zones.map((z) => z.polygon)
  const bxs = boundary.map((p) => p[0])
  const bys = boundary.map((p) => p[1])
  const size = Math.max(Math.max(...bxs) - Math.min(...bxs), Math.max(...bys) - Math.min(...bys), 40)
  const step = Math.max(8, size * 0.05)
  const yard = boundary.length > 2 ? pointInside(boundary, centroid(boundary), avoid) : ([0, 0] as XY)
  const spot = (i: number): XY => pointInside(boundary, near(yard, (i % 3) * step - step, -Math.floor(i / 3) * step), avoid)
  let i = 0
  for (const type of ['pump', 'tank', 'flow_meter', 'pressure_sensor', 'gateway', 'weather_station'] as DeviceType[]) {
    if (!hasShared(type)) out.push({ type, at: spot(i) })
    i++
  }
  return out
}
