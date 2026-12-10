import clsx from 'clsx'
import L from 'leaflet'
import { Check, Cpu, Download, Layers, Move, PenLine, Plus, Sparkles, Trash2, Undo2, X } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { MapContainer, Marker, Polygon, Polyline, Rectangle, Tooltip, useMap, useMapEvents, ZoomControl } from 'react-leaflet'
import { Link, useSearchParams } from 'react-router-dom'
import { DeviceDetailBody } from '../components/DeviceDrawer'
import { BaseLayerSwitch, BaseTiles, useBaseLayer } from '../components/GeoMap'
import { demoDevicePlan } from '../lib/demoDevices'
import { downloadText, farmToKml, fileSafe } from '../lib/kml'
import { toGeo, toLocal, type XY } from '../lib/geo'
import { ZoneButtons } from '../components/controls'
import { draftFrom, ZoneFormModal } from '../components/ZoneForm'
import { Badge, Button, toneOf, HealthBadge, KeyValue, MoistureBar, Select, SimTag } from '../components/ui'
import { api } from '../lib/api'
import { deviceReading, fmtTime, litres, num, TYPE_LABEL } from '../lib/format'
import { usePrefs } from '../lib/prefs'
import { runAction, useCan, useSnap, useStore } from '../lib/store'
import type { Device, DeviceType, Health, Zone } from '../lib/types'
import { ZoneStatusBadge } from './Overview'
import { t as _t, tx as _tx, v as _v } from '../lib/i18n'

type LayerKey = 'zones' | 'pipes' | 'valves' | 'sensors' | 'water' | 'infra' | 'alerts'
const LAYERS: { key: LayerKey; label: string }[] = [
  { key: 'zones', label: 'Zones' },
  { key: 'pipes', label: 'Pipes' },
  { key: 'valves', label: 'Valves' },
  { key: 'sensors', label: 'Sensors' },
  { key: 'water', label: 'Pumps & tank' },
  { key: 'infra', label: 'Weather & gateway' },
  { key: 'alerts', label: 'Problems only' },
]

const LAYER_OF: Record<DeviceType, LayerKey> = {
  valve: 'valves',
  soil_moisture_sensor: 'sensors',
  temperature_sensor: 'sensors',
  humidity_sensor: 'sensors',
  flow_meter: 'sensors',
  pressure_sensor: 'sensors',
  pump: 'water',
  tank: 'water',
  weather_station: 'infra',
  gateway: 'infra',
}

const GLYPH: Record<DeviceType, string> = {
  valve: 'V',
  soil_moisture_sensor: 'M',
  temperature_sensor: 'T',
  humidity_sensor: 'H',
  flow_meter: 'F',
  pressure_sensor: 'P',
  pump: '⚙',
  tank: '▤',
  weather_station: '☁',
  gateway: '⌁',
}

/** Farm coordinates are metres on a local grid: x east, y north. A farm drawn on the real map has a geo
 * origin and is shown on satellite / street tiles; the demo farm is a schematic on Leaflet's CRS.Simple,
 * where [lat, lng] = [y, x]. */
interface Projection {
  geo: boolean
  ll: (x: number, y: number) => [number, number]
  xy: (lat: number, lng: number) => XY
}
function projection(origin: { lat: number; lng: number } | null): Projection {
  if (!origin) return { geo: false, ll: (x, y) => [y, x], xy: (lat, lng) => [Math.round(lng), Math.round(lat)] }
  return {
    geo: true,
    ll: (x, y) => {
      const g = toGeo([x, y], origin)
      return [g.lat, g.lng]
    },
    xy: (lat, lng) => {
      const [x, y] = toLocal({ lat, lng }, origin)
      return [Math.round(x * 100) / 100, Math.round(y * 100) / 100]
    },
  }
}

const PLACEABLE: DeviceType[] = ['valve', 'soil_moisture_sensor', 'temperature_sensor', 'humidity_sensor', 'flow_meter', 'pressure_sensor', 'pump', 'tank', 'weather_station', 'gateway']

function deviceIcon(d: Device, selected: boolean, editing: boolean, dark: boolean) {
  const st = d.runtime.status
  const isValve = d.type === 'valve'
  const open = isValve && d.runtime.readings.position === 'open'
  const big = d.type === 'pump' || d.type === 'tank' || d.type === 'gateway' || d.type === 'weather_station'
  const touch = typeof matchMedia !== 'undefined' && matchMedia('(pointer: coarse)').matches
  const size = (big ? 26 : 20) + (touch ? 8 : 0) // bigger targets for fingers
  const base = dark ? '#161b19' : '#ffffff'
  const fill = isValve && open ? '#1f6f9f' : base
  const text = isValve && open ? '#ffffff' : dark ? '#e1e7e4' : '#374151'
  const ring = toneOf(st).hex
  const html = `<div class="${st === 'critical' ? 'pulse-critical' : ''}" style="width:${size}px;height:${size}px;border-radius:${isValve ? '4px' : '50%'};background:${fill};border:2.5px solid ${st === 'ok' ? (isValve ? (dark ? '#4aa3d6' : '#1f6f9f') : dark ? '#9ba7a1' : '#4b5563') : ring};display:flex;align-items:center;justify-content:center;font:600 ${big ? 13 : 10}px/1 Inter,system-ui,sans-serif;color:${text};box-shadow:${selected ? '0 0 0 3px #f59e0b' : '0 1px 2px rgba(0,0,0,.25)'};${st === 'offline' ? 'opacity:.6;border-style:dashed;' : ''}${editing ? 'cursor:move;' : ''}">${GLYPH[d.type]}</div>`
  return L.divIcon({ html, className: 'map-marker', iconSize: [size, size], iconAnchor: [size / 2, size / 2] })
}

function zoneStyle(z: Zone, selected: boolean) {
  const h: Health = z.metrics.health
  const color = h === 'ok' ? '#2f7a4a' : toneOf(h).hex
  const irrigating = z.metrics.status === 'irrigating'
  return {
    color: selected ? '#f59e0b' : color,
    weight: selected ? 3 : 1.5,
    fillColor: irrigating ? '#2b87bd' : h === 'ok' ? '#6fae7f' : color,
    fillOpacity: irrigating ? 0.3 : h === 'ok' ? 0.18 : h === 'critical' ? 0.22 : 0.12,
    dashArray: z.runtime.paused ? '6 4' : undefined,
  }
}

function FitBounds({ w, h, P }: { w: number; h: number; P: Projection }) {
  const map = useMap()
  useEffect(() => {
    const fit = () => map.fitBounds([P.ll(0, 0), P.ll(w, h)], { padding: [16, 16] })
    fit()
    const ro = new ResizeObserver(() => {
      map.invalidateSize()
    })
    ro.observe(map.getContainer())
    return () => ro.disconnect()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [map, w, h, P.geo])
  return null
}

function ClickCapture({ onClick, P }: { onClick: (x: number, y: number) => void; P: Projection }) {
  useMapEvents({
    click(e) {
      const [x, y] = P.xy(e.latlng.lat, e.latlng.lng)
      onClick(x, y)
    },
  })
  return null
}

type Selection = { kind: 'zone' | 'device'; id: string } | null
type DrawState = { target: 'new' | string; points: [number, number][] } | null

export default function MapPage() {
  const snap = useSnap()
  const canEdit = useCan('manager')
  const toast = useStore((s) => s.toast)
  const [params, setParams] = useSearchParams()
  const [layers, setLayers] = useState<Record<LayerKey, boolean>>({ zones: true, pipes: true, valves: true, sensors: true, water: true, infra: true, alerts: false })
  const [sel, setSel] = useState<Selection>(null)
  const [editLayout, setEditLayout] = useState(false)
  const [draw, setDraw] = useState<DrawState>(null)
  const [newZonePoly, setNewZonePoly] = useState<[number, number][] | null>(null)
  const [showLayers, setShowLayers] = useState(false)
  const dark = usePrefs((s) => s.dark)
  const W = snap.farm.width_m
  const H = snap.farm.height_m
  const origin = snap.farm.geo_origin
  const P = useMemo(() => projection(origin), [origin?.lat, origin?.lng]) // eslint-disable-line react-hooks/exhaustive-deps
  const ll = P.ll
  const [baseLayer, setBaseLayer] = useBaseLayer()
  const [placing, setPlacing] = useState<{ type: DeviceType; source: 'simulated' | 'external' } | null>(null)
  const [showPalette, setShowPalette] = useState(false)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (params.get('draw') === '1' && canEdit) {
      setDraw({ target: 'new', points: [] })
      params.delete('draw')
      setParams(params, { replace: true })
    }
  }, [params, setParams, canEdit])

  const visibleDevices = useMemo(
    () => snap.devices.filter((d) => layers[LAYER_OF[d.type]] && (!layers.alerts || d.runtime.status !== 'ok')),
    [snap.devices, layers],
  )

  const zoneOfPipe = (circuit: string, path: [number, number][]) => {
    // A pipe is "flowing" when any open valve sits near its end point.
    const end = path[path.length - 1]
    return snap.devices.some((d) => d.type === 'valve' && d.runtime.readings.position === 'open' && Math.hypot(d.position.x - end[0], d.position.y - end[1]) < 40 && (!d.circuit || d.circuit === circuit))
  }
  const circuitFlowing = (circuit: string) => snap.devices.some((d) => d.type === 'pump' && d.circuit === circuit && d.runtime.readings.running && (d.runtime.readings.flow as number) > 0)

  const moveDevice = async (d: Device, x: number, y: number) => {
    x = Math.max(0, Math.min(W, x))
    y = Math.max(0, Math.min(H, y))
    await runAction(() => api.put(`/api/devices/${d.id}`, { position: { x, y, lat: null, lng: null }, auto_zone: P.geo }), { success: `${d.name} moved`, failure: 'Could not move the device' })
  }

  const placeDevice = async (x: number, y: number) => {
    if (!placing) return
    const d = await runAction(() => api.post<Device>('/api/devices', { type: placing.type, source: placing.source, x, y }), { success: `${TYPE_LABEL[placing.type]} added`, failure: 'Could not add the device' })
    if (d) setSel({ kind: 'device', id: d.id })
  }

  const addDemoDevices = async () => {
    const zones = snap.zones.map((z) => ({ polygon: z.polygon as XY[], environment: z.environment }))
    const existing = snap.devices.map((d) => ({ type: d.type, at: [d.position.x, d.position.y] as XY }))
    const boundary = (snap.farm.boundary.length > 2 ? snap.farm.boundary : [[0, 0], [W, 0], [W, H], [0, H]]) as XY[]
    const plan = demoDevicePlan(boundary, zones, existing)
    if (!plan.length) return toast({ tone: 'info', title: 'Nothing to add', message: 'Every zone already has its basic equipment.' })
    setBusy(true)
    let added = 0
    try {
      for (const p of plan) {
        await api.post('/api/devices', { type: p.type, source: 'simulated', x: Math.max(0, Math.min(W, p.at[0])), y: Math.max(0, Math.min(H, p.at[1])) })
        added++
      }
      toast({ tone: 'success', title: _t('{a} demo devices added', { a: _v(added) }), message: 'They are simulated, so you can test everything now. Drag them to where the real ones are.' })
    } catch (e) {
      toast({ tone: 'error', title: 'Could not add every device', message: String((e as Error).message ?? e) })
    } finally {
      setBusy(false)
    }
  }

  const onMapClick = (x: number, y: number) => {
    if (draw) {
      if (x < 0 || y < 0 || x > W || y > H) return toast({ tone: 'warning', title: 'Outside the farm', message: 'Zone points must be inside the farm boundary.' })
      setDraw({ ...draw, points: [...draw.points, [x, y]] })
    } else if (placing) {
      if (x < 0 || y < 0 || x > W || y > H) return toast({ tone: 'warning', title: 'Outside the farm', message: 'Place equipment inside the farm map.' })
      placeDevice(x, y)
    } else setSel(null)
  }

  const finishDraw = async () => {
    if (!draw || draw.points.length < 3) return
    if (draw.target === 'new') {
      setNewZonePoly(draw.points)
      setDraw(null)
      return
    }
    const z = snap.zones.find((x) => x.id === draw.target)
    if (!z) return setDraw(null)
    const ok = await runAction(() => api.put(`/api/zones/${z.id}`, { ...draftFrom(z), polygon: draw.points }), { success: `${z.name}: boundary updated`, failure: 'Boundary could not be saved' })
    if (ok) setDraw(null)
  }

  const selZone = sel?.kind === 'zone' ? snap.zones.find((z) => z.id === sel.id) : undefined
  const selDevice = sel?.kind === 'device' ? snap.devices.find((d) => d.id === sel.id) : undefined

  return (
    <div className="-mx-3 -mt-4 flex h-[calc(100dvh-3.5rem-4rem)] flex-col sm:-mx-5 lg:h-[calc(100dvh-3.5rem)] lg:flex-row">
      {/* Zone list */}
      <aside className="hidden w-64 shrink-0 flex-col border-r border-gray-200 bg-surface xl:flex">
        <div className="border-b border-gray-100 px-3 py-2.5">
          <h1 className="text-sm font-semibold">{_t('Farm map')}</h1>
          <p className="text-xs text-gray-500">{_t(P.geo ? 'Your farm on the map. Positions are where you placed the equipment.' : 'Schematic layout on a local grid (metres). Not GPS surveyed.')}</p>
        </div>
        <ul className="flex-1 divide-y divide-gray-100 overflow-y-auto">
          {snap.zones.map((z) => (
            <li key={z.id}>
              <button onClick={() => setSel({ kind: 'zone', id: z.id })} className={clsx('w-full px-3 py-2 text-left hover:bg-gray-50', sel?.id === z.id && 'bg-brand-50')}>
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-sm font-medium">{_tx(z.name)}</span>
                  <HealthBadge status={z.metrics.health} />
                </div>
                <div className="mt-0.5 flex items-center justify-between text-xs text-gray-500">
                  <span>{_tx(z.crop_name)}</span>
                  <span className="num">
                    {num(z.metrics.moisture, 0)}% · {_tx(z.metrics.status === 'irrigating' ? <span className="text-water-700">{_t('irrigating')}</span> : z.runtime.paused ? 'paused' : 'idle')}
                  </span>
                </div>
              </button>
            </li>
          ))}
        </ul>
        {_tx(canEdit && (
          <div className="border-t border-gray-100 p-3">
            <Button variant="primary" size="sm" className="w-full" icon={<Plus className="h-4 w-4" />} onClick={() => { setSel(null); setDraw({ target: 'new', points: [] }) }} disabled={!!draw}>
              {_t('Draw new zone')}
            </Button>
          </div>
        ))}
      </aside>

      {/* Map */}
      <div className="relative min-h-0 flex-1">
        <MapContainer
          key={P.geo ? `geo-${snap.farm.id}` : 'schematic'}
          crs={P.geo ? L.CRS.EPSG3857 : L.CRS.Simple}
          bounds={[ll(0, 0), ll(W, H)]}
          minZoom={P.geo ? 3 : -2}
          maxZoom={P.geo ? 21 : 3}
          zoomSnap={0.25}
          maxBounds={P.geo ? undefined : [[-150, -150], [H + 150, W + 150]]}
          attributionControl={P.geo}
          zoomControl={false}
          className={clsx('h-full w-full', (draw || placing) && 'cursor-crosshair')}
        >
          <FitBounds w={W} h={H} P={P} />
          <ZoomControl position="bottomleft" zoomInTitle={_t('Zoom in')} zoomOutTitle={_t('Zoom out')} />
          <ClickCapture onClick={onMapClick} P={P} />
          {P.geo ? <BaseTiles layer={baseLayer} /> : <Rectangle bounds={[[0, 0], [H, W]]} pathOptions={{ color: dark ? '#3b4642' : '#9ca3af', weight: 1, fillColor: dark ? '#121714' : '#f7f8f4', fillOpacity: 1, interactive: false }} />}
          {_tx(snap.farm.boundary.length > 2 && <Polygon positions={snap.farm.boundary.map(([x, y]) => ll(x, y))} pathOptions={{ color: P.geo ? '#fbbf24' : '#6b7280', weight: P.geo ? 2.5 : 1.5, dashArray: '8 6', fill: false, interactive: false }} />)}

          {_tx(layers.zones &&
            snap.zones.map((z) => (
              <Polygon
                key={z.id + z.polygon.join()}
                positions={z.polygon.map(([x, y]) => ll(x, y))}
                pathOptions={zoneStyle(z, sel?.id === z.id)}
                eventHandlers={{ click: (e) => { if (draw || placing) return; L.DomEvent.stopPropagation(e); setSel({ kind: 'zone', id: z.id }) } }}
                interactive={!draw && !placing}
              >
                <Tooltip permanent direction="center" className="zone-label">
                  {_tx(z.name)} · {num(z.metrics.moisture, 0)}%
                </Tooltip>
              </Polygon>
            )))}

          {_tx(layers.pipes &&
            snap.pipes.map((p) => {
              const flowing = circuitFlowing(p.circuit) && (p.kind === 'main' || zoneOfPipe(p.circuit, p.path))
              return (
                <Polyline
                  key={p.id}
                  positions={p.path.map(([x, y]) => ll(x, y))}
                  pathOptions={{ color: flowing ? '#1f6f9f' : '#94a3b8', weight: p.kind === 'main' ? 4 : 2.5, dashArray: flowing ? '8 4' : undefined, className: flowing ? 'irrigating-path' : undefined, interactive: false }}
                />
              )
            }))}

          {visibleDevices.map((d) => (
            <Marker
              key={d.id + (editLayout ? '-e' : '')}
              position={ll(d.position.x, d.position.y)}
              icon={deviceIcon(d, sel?.id === d.id, editLayout, dark)}
              draggable={editLayout}
              eventHandlers={{
                click: () => !draw && setSel({ kind: 'device', id: d.id }),
                dragend: (e) => {
                  const p = (e.target as L.Marker).getLatLng()
                  const [x, y] = P.xy(p.lat, p.lng)
                  moveDevice(d, x, y)
                },
              }}
            >
              <Tooltip direction="top" offset={[0, -10]}>
                <div className="text-xs">
                  <div className="font-semibold">{_tx(d.name)}</div>
                  <div>{deviceReading(d)}</div>
                  {_tx(d.runtime.status !== 'ok' && <div style={{ color: toneOf(d.runtime.status).hex }}>{_tx(d.runtime.status_text)}</div>)}
                </div>
              </Tooltip>
            </Marker>
          ))}

          {_tx(draw && draw.points.length > 0 && (
            <>
              <Polyline positions={[...draw.points, ...(draw.points.length > 2 ? [draw.points[0]] : [])].map(([x, y]) => ll(x, y))} pathOptions={{ color: '#f59e0b', weight: 2.5, dashArray: '6 4' }} />
              {draw.points.map(([x, y], i) => (
                <Marker key={i} position={ll(x, y)} icon={L.divIcon({ html: '<div style="width:10px;height:10px;border-radius:50%;background:#f59e0b;border:2px solid #fff"></div>', className: 'map-marker', iconSize: [10, 10], iconAnchor: [5, 5] })} />
              ))}
            </>
          ))}
        </MapContainer>

        {/* Toolbar */}
        <div className="pointer-events-none absolute inset-x-2 top-2 z-[500] flex flex-wrap items-start justify-between gap-2">
          <div className="pointer-events-auto flex flex-wrap gap-2">
            <div className="relative">
              <Button size="sm" icon={<Layers className="h-4 w-4" />} onClick={() => setShowLayers(!showLayers)}>
                {_t('Layers')}
              </Button>
              {_tx(showLayers && (
                <div className="absolute top-full left-0 mt-1 w-48 rounded-md border border-gray-200 bg-surface p-2 shadow-lg">
                  {LAYERS.map((l) => (
                    <label key={l.key} className="flex items-center gap-2 rounded px-1.5 py-1 text-sm hover:bg-gray-50">
                      <input type="checkbox" checked={layers[l.key]} onChange={(e) => setLayers({ ...layers, [l.key]: e.target.checked })} className="accent-brand-700" />
                      {_tx(l.label)}
                    </label>
                  ))}
                </div>
              ))}
            </div>
            {_tx(canEdit && !draw && (
              <>
                <Button size="sm" variant={editLayout ? 'primary' : 'secondary'} icon={<Move className="h-4 w-4" />} onClick={() => setEditLayout(!editLayout)}>
                  {_tx(editLayout ? 'Done moving' : 'Move devices')}
                </Button>
                <div className="relative">
                  <Button size="sm" variant={placing || showPalette ? 'primary' : 'secondary'} icon={<Cpu className="h-4 w-4" />} onClick={() => { if (placing) { setPlacing(null); setShowPalette(false) } else setShowPalette(!showPalette) }}>
                    {_t(placing ? 'Stop adding' : 'Add device')}
                  </Button>
                  {showPalette && !placing && (
                    <DevicePalette
                      busy={busy}
                      onPick={(type, source) => { setPlacing({ type, source }); setShowPalette(false); setSel(null) }}
                      onDemo={() => { setShowPalette(false); addDemoDevices() }}
                    />
                  )}
                </div>
                <Button size="sm" className="xl:hidden" icon={<Plus className="h-4 w-4" />} onClick={() => { setSel(null); setDraw({ target: 'new', points: [] }) }}>
                  {_t('New zone')}
                </Button>
              </>
            ))}
          </div>
          {P.geo ? (
            <div className="pointer-events-auto flex flex-wrap items-center justify-end gap-1.5">
              <BaseLayerSwitch layer={baseLayer} onChange={setBaseLayer} />
              <Button
                size="sm"
                icon={<Download className="h-3.5 w-3.5" />}
                title={_t('Download the farm as a KML file that opens in Google Earth')}
                onClick={() => {
                  const g = ([x, y]: XY) => toGeo([x, y], origin!)
                  const kml = farmToKml({
                    name: snap.farm.name,
                    boundary: (snap.farm.boundary as XY[]).map(g),
                    zones: snap.zones.map((z) => ({ name: z.name, crop: snap.crops.find((c) => c.id === z.crop_id)?.name ?? z.crop_id, polygon: (z.polygon as XY[]).map(g) })),
                    devices: snap.devices.map((d) => ({ id: d.id, name: d.name, type: TYPE_LABEL[d.type] ?? d.type, source: d.source, at: g([d.position.x, d.position.y]) })),
                  })
                  downloadText(`${fileSafe(snap.farm.name)}.kml`, kml)
                }}
              >
                {_t('Google Earth')}
              </Button>
            </div>
          ) : (
            <span className="pointer-events-auto hidden rounded bg-surface/90 px-2 py-1 text-[11px] text-gray-600 shadow-sm sm:block">{_t('Schematic, simulated layout · 1 grid unit = 1 m')}</span>
          )}
        </div>

        {_tx(editLayout && <div className="absolute bottom-3 left-1/2 z-[500] -translate-x-1/2 rounded-md bg-black/80 px-3 py-1.5 text-xs text-white">{_t('Drag a marker to its installed position. Changes are saved immediately.')}</div>)}
        {placing && (
          <div className="absolute bottom-3 left-1/2 z-[500] flex w-[min(30rem,calc(100%-1rem))] -translate-x-1/2 flex-wrap items-center gap-2 rounded-lg border border-amber-300 bg-surface p-2.5 shadow-lg">
            <Plus className="h-4 w-4 text-amber-600" />
            <span className="flex-1 text-sm">{_t('Click the map to place a {a} ({b}). Each click adds one.', { a: TYPE_LABEL[placing.type].toLowerCase(), b: _t(placing.source === 'external' ? 'real device' : 'simulated') })}</span>
            <Button size="sm" icon={<X className="h-4 w-4" />} onClick={() => setPlacing(null)}>
              {_t('Done')}
            </Button>
          </div>
        )}

        {_tx(draw && (
          <div className="absolute bottom-3 left-1/2 z-[500] flex w-[min(34rem,calc(100%-1rem))] -translate-x-1/2 flex-wrap items-center gap-2 rounded-lg border border-amber-300 bg-surface p-2.5 shadow-lg">
            <PenLine className="h-4 w-4 text-amber-600" />
            <span className="flex-1 text-sm">{_t('{a}: click the map to add corner points ({b} so far, at least 3).', { a: _v(draw.target === 'new' ? 'New zone' : `Redraw ${snap.zones.find((z) => z.id === draw.target)?.name}`), b: _v(draw.points.length) })}</span>
            <Button size="sm" variant="ghost" icon={<Undo2 className="h-4 w-4" />} onClick={() => setDraw({ ...draw, points: draw.points.slice(0, -1) })} disabled={!draw.points.length}>
              {_t('Undo')}
            </Button>
            <Button size="sm" icon={<X className="h-4 w-4" />} onClick={() => setDraw(null)}>
              {_t('Cancel')}
            </Button>
            <Button size="sm" variant="primary" icon={<Check className="h-4 w-4" />} onClick={finishDraw} disabled={draw.points.length < 3}>
              {_t('Finish')}
            </Button>
          </div>
        ))}

        {/* Legend */}
        <div className="absolute right-2 bottom-2 z-[400] hidden rounded-md border border-gray-200 bg-surface/95 p-2 text-[11px] text-gray-600 shadow-sm md:block">
          <div className="mb-1 font-semibold text-gray-800">{_t('Legend')}</div>
          <div className="grid grid-cols-2 gap-x-3 gap-y-0.5">
            <span><b>{_t('V')}</b>{' '}{_t('valve (blue = open)')}</span>
            <span><b>{_t('M')}</b>{' '}{_t('soil moisture')}</span>
            <span><b>{_t('T')}</b>/<b>{_t('H')}</b>{' '}{_t('temp / humidity')}</span>
            <span><b>{_t('F')}</b>/<b>{_t('P')}</b>{' '}{_t('flow / pressure')}</span>
            <span><span style={{ color: '#2f7a4a' }}>■</span>{' '}{_t('normal')}</span>
            <span><span style={{ color: '#ea7a0c' }}>■</span>{' '}{_t('warning')}</span>
            <span><span style={{ color: '#dc2626' }}>■</span>{' '}{_t('critical')}</span>
            <span><span style={{ color: '#2b87bd' }}>■</span>{' '}{_t('irrigating')}</span>
          </div>
        </div>
      </div>

      {/* Detail panel */}
      {_tx((selZone || selDevice) && (
        <aside className="max-h-[55%] shrink-0 overflow-y-auto border-t border-gray-200 bg-surface lg:max-h-none lg:w-96 lg:border-t-0 lg:border-l">
          <div className="sticky top-0 z-10 flex items-center justify-between border-b border-gray-100 bg-surface px-4 py-2.5">
            <div className="min-w-0">
              <div className="truncate text-sm font-semibold">{_tx(selZone?.name ?? selDevice?.name)}</div>
              <div className="text-xs text-gray-500">{_tx(selZone ? `${selZone.crop_name} · ${num(selZone.area_ha, 2)} ha` : selDevice && `${selDevice.id} · ${TYPE_LABEL[selDevice.type]}`)}</div>
            </div>
            <button onClick={() => setSel(null)} className="rounded p-1 text-gray-500 hover:bg-gray-100" aria-label={_t('Close panel')}>
              <X className="h-4 w-4" />
            </button>
          </div>
          <div className="p-4">
            {_tx(selZone && <ZonePanel zone={selZone} onRedraw={() => { setDraw({ target: selZone.id, points: [] }); }} onDeleted={() => setSel(null)} onSelectDevice={(id) => setSel({ kind: 'device', id })} />)}
            {_tx(selDevice && (
              <div className="space-y-4">
                {canEdit && <AssignZone device={selDevice} />}
                {canEdit && <DeviceSetup device={selDevice} onRemoved={() => setSel(null)} />}
                <DeviceDetailBody device={selDevice} compact />
              </div>
            ))}
          </div>
        </aside>
      ))}

      {_tx(newZonePoly && <ZoneFormModal open polygon={newZonePoly} onClose={() => setNewZonePoly(null)} onSaved={(z) => setSel({ kind: 'zone', id: z.id })} />)}
    </div>
  )
}

function DevicePalette({ onPick, onDemo, busy }: { onPick: (t: DeviceType, s: 'simulated' | 'external') => void; onDemo: () => void; busy: boolean }) {
  const [source, setSource] = useState<'simulated' | 'external'>('simulated')
  return (
    <div className="absolute top-full left-0 z-[600] mt-1 w-72 space-y-2 rounded-md border border-gray-200 bg-surface p-2.5 shadow-lg">
      <Button size="sm" variant="water" className="w-full" icon={<Sparkles className="h-4 w-4" />} onClick={onDemo} disabled={busy}>
        {_t(busy ? 'Adding…' : 'Add demo devices for testing')}
      </Button>
      <div role="group" aria-label={_t('Device source')} className="grid grid-cols-2 overflow-hidden rounded-md border border-gray-300 text-xs font-medium">
        {(['simulated', 'external'] as const).map((s) => (
          <button key={s} type="button" aria-pressed={source === s} onClick={() => setSource(s)} className={clsx('min-h-8 px-2 py-1.5', source === s ? (s === 'simulated' ? 'bg-violet-700 text-white' : 'bg-teal-700 text-white') : 'bg-surface text-gray-700 hover:bg-gray-50')}>
            {_t(s === 'simulated' ? 'Simulated (for testing)' : 'Real device')}
          </button>
        ))}
      </div>
      <div className="grid grid-cols-2 gap-1">
        {PLACEABLE.map((t) => (
          <button key={t} type="button" onClick={() => onPick(t, source)} className="flex min-h-8 items-center gap-1.5 rounded border border-gray-200 px-1.5 py-1 text-left text-xs hover:bg-gray-50">
            <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-gray-400 text-[10px] font-bold">{GLYPH[t]}</span>
            {TYPE_LABEL[t]}
          </button>
        ))}
      </div>
    </div>
  )
}

function DeviceSetup({ device, onRemoved }: { device: Device; onRemoved: () => void }) {
  const confirm = useStore((s) => s.confirm)
  const real = device.source === 'external'
  const switchSource = async () => {
    const to = real ? 'simulated' : 'external'
    if (!(await confirm({
      title: real ? `Simulate ${device.name}?` : `Make ${device.name} a real device?`,
      message: real ? 'The simulator plays this device from now on; data from the real device is refused.' : 'The simulator stops playing it. The device shows "waiting for first reading" until the real one reports through the device API (Settings → Connect devices).',
      confirmLabel: real ? 'Use simulation' : 'Make real',
    }))) return
    await runAction(() => api.put(`/api/devices/${device.id}`, { source: to }), { success: real ? 'Device is simulated now' : 'Device is waiting for the real one', failure: 'Could not change the device' })
  }
  const remove = async () => {
    if (!(await confirm({ title: `Remove ${device.name}?`, message: 'It disappears from the map and its schedules. Its past readings stay in the history.', confirmLabel: 'Remove device', tone: 'danger' }))) return
    if (await runAction(() => api.del(`/api/devices/${device.id}`), { success: 'Device removed' })) onRemoved()
  }
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-md border border-gray-200 p-2 text-xs">
      <Badge tone={real ? 'green' : 'purple'}>{_t(real ? 'Real device' : 'Simulated')}</Badge>
      <Button size="sm" onClick={switchSource}>
        {_t(real ? 'Simulate instead' : 'Switch to real device')}
      </Button>
      <Button size="sm" variant="ghost" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={remove}>
        {_t('Remove')}
      </Button>
    </div>
  )
}

function AssignZone({ device }: { device: Device }) {
  const snap = useSnap()
  const change = (zid: string) =>
    runAction(() => api.put(`/api/devices/${device.id}`, zid ? { zone_id: zid } : { clear_zone: true }), { success: zid ? 'Device assigned to zone' : 'Device unassigned' })
  return (
    <label className="flex items-center gap-2 text-sm">
      <span className="shrink-0 text-gray-600">{_t('Zone')}</span>
      <Select value={device.zone_id ?? ''} onChange={(e) => change(e.target.value)}>
        <option value="">{_t('Not assigned (shared equipment)')}</option>
        {snap.zones.map((z) => (
          <option key={z.id} value={z.id}>
            {_tx(z.name)}
          </option>
        ))}
      </Select>
    </label>
  )
}

function ZonePanel({ zone, onRedraw, onDeleted, onSelectDevice }: { zone: Zone; onRedraw: () => void; onDeleted: () => void; onSelectDevice: (id: string) => void }) {
  const snap = useSnap()
  const canEdit = useCan('manager')
  const confirm = useStore((s) => s.confirm)
  const [editing, setEditing] = useState(false)
  const m = zone.metrics
  const devices = snap.devices.filter((d) => d.zone_id === zone.id)
  const alerts = snap.alerts.filter((a) => a.zone_id === zone.id && a.status !== 'resolved')
  const remove = async () => {
    if (!(await confirm({ title: `Delete ${zone.name}?`, message: 'The zone and its schedules are removed. Its devices stay on the map, unassigned.', confirmLabel: 'Delete zone', tone: 'danger' }))) return
    if (await runAction(() => api.del(`/api/zones/${zone.id}`), { success: 'Zone deleted' })) onDeleted()
  }
  return (
    <div className="space-y-4 text-sm">
      <div className="flex flex-wrap gap-2">
        <HealthBadge status={m.health} />
        <ZoneStatusBadge zone={zone} />
        {devices.some((d) => d.source !== 'external') && <SimTag />}
        {devices.some((d) => d.source === 'external') && <SimTag real />}
      </div>
      {_tx(m.health !== 'ok' && <p className={clsx('rounded-md p-2 text-sm', toneOf(m.health).bg, toneOf(m.health).text)}>{_tx(m.health_text)}</p>)}
      <div>
        <div className="mb-1 flex justify-between text-xs text-gray-500">
          <span>{_t('Soil moisture')}</span>
          <span className="num text-base font-semibold text-gray-900">{num(m.moisture, 0)}%</span>
        </div>
        <MoistureBar value={m.moisture} th={zone.thresholds_effective} />
      </div>
      <KeyValue
        items={[
          ['Flow now', `${num(m.flow, 0)} L/min`],
          ['Water today', litres(m.litres_today)],
          ['Valves open', `${m.open_valves.length} of ${m.valve_count}`],
          ['Temperature', `${num(m.temperature, 1)} °C`],
          ['Humidity', `${num(m.humidity, 0)}%`],
          ['Pressure', m.pressure === null ? '—' : `${num(m.pressure, 2)} bar`],
          ['Next run', zone.runtime.next_scheduled ? fmtTime(zone.runtime.next_scheduled) : 'none'],
        ]}
      />
      <ZoneButtons zone={zone} compact />
      {_tx(alerts.length > 0 && (
        <div>
          <div className="mb-1 text-xs font-medium text-gray-500">{_t('Active alerts')}</div>
          <ul className="space-y-1">
            {alerts.map((a) => (
              <li key={a.id} className={clsx('rounded px-2 py-1 text-xs', a.severity === 'critical' ? 'bg-red-50 text-red-700' : a.severity === 'warning' ? 'bg-orange-50 text-orange-700' : 'bg-gray-50 text-gray-700')}>
                {_tx(a.title)}
              </li>
            ))}
          </ul>
        </div>
      ))}
      <div>
        <div className="mb-1 text-xs font-medium text-gray-500">{_t('Equipment in this zone ({a})', { a: _v(devices.length) })}</div>
        <div className="flex flex-wrap gap-1">
          {devices.map((d) => (
            <button key={d.id} onClick={() => onSelectDevice(d.id)} className="inline-flex items-center gap-1 rounded border border-gray-200 px-1.5 py-0.5 text-xs hover:bg-gray-50">
              <span className="h-1.5 w-1.5 rounded-full" style={{ background: toneOf(d.runtime.status).hex }} />
              {d.id}
            </button>
          ))}
        </div>
      </div>
      <div className="flex flex-wrap gap-2 border-t border-gray-100 pt-3">
        <Link to={`/zones/${zone.id}`} className="text-sm font-medium text-water-700 hover:underline">
          {_t('Open zone page →')}
        </Link>
      </div>
      {_tx(canEdit && (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" onClick={() => setEditing(true)}>
            {_t('Edit settings')}
          </Button>
          <Button size="sm" icon={<PenLine className="h-3.5 w-3.5" />} onClick={onRedraw}>
            {_t('Redraw boundary')}
          </Button>
          <Button size="sm" variant="ghost" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={remove}>
            {_t('Delete')}
          </Button>
        </div>
      ))}
      {zone.user_created && <Badge>{_t('Created by a user')}</Badge>}
      {editing && <ZoneFormModal open zone={zone} onClose={() => setEditing(false)} />}
    </div>
  )
}
