// Farm setup wizard: name the farm, find it on the map, draw its boundary and zones, place
// equipment (simulated for testing, or real devices that connect later) and create it.
import clsx from 'clsx'
import L from 'leaflet'
import { ArrowLeft, ArrowRight, Check, Crosshair, LocateFixed, MapPin, PenLine, Search, Sparkles, Trash2, Undo2, X } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { MapContainer, Marker, Polygon, Polyline, Tooltip, useMapEvents, ZoomControl } from 'react-leaflet'
import { useNavigate } from 'react-router-dom'
import { EarthImport, type EarthImportResult } from '../components/EarthImport'
import { BaseLayerSwitch, BaseTiles, useBaseLayer } from '../components/GeoMap'
import { Badge, Button, Card, Field, Input, PageHeader, Select } from '../components/ui'
import { api } from '../lib/api'
import { demoDevicePlan } from '../lib/demoDevices'
import { ENGINE } from '../lib/engine'
import { TYPE_LABEL } from '../lib/format'
import { areaHa, areaHaGeo, fmtArea, inPolygon, toGeo, toLocal, type LatLng, type XY } from '../lib/geo'
import { t as _t, tx as _tx, v as _v } from '../lib/i18n'
import { runAction, useCan, useSnap, useStore } from '../lib/store'
import type { DeviceType } from '../lib/types'

type Source = 'simulated' | 'external'
interface DraftZone {
  name: string
  crop_id: string
  environment: 'open_field' | 'greenhouse'
  soil_type: string
  polygon: LatLng[]
}
interface DraftDevice {
  key: string
  type: DeviceType
  source: Source
  at: LatLng
  name?: string
  nominal_flow_lpm?: number
  capacity_l?: number
}
interface Draft {
  step: number
  name: string
  timezone: string
  description: string
  view: { center: LatLng; zoom: number } | null
  boundary: LatLng[]
  zones: DraftZone[]
  devices: DraftDevice[]
}

const STORE_KEY = 'setup-draft-v1'
const STEPS = ['Farm', 'Location', 'Boundary', 'Zones', 'Equipment', 'Review'] as const
const DEVICE_TYPES: DeviceType[] = ['valve', 'soil_moisture_sensor', 'temperature_sensor', 'humidity_sensor', 'flow_meter', 'pressure_sensor', 'pump', 'tank', 'weather_station', 'gateway']
export const GLYPH: Record<DeviceType, string> = {
  valve: 'V', soil_moisture_sensor: 'M', temperature_sensor: 'T', humidity_sensor: 'H', flow_meter: 'F',
  pressure_sensor: 'P', pump: '⚙', tank: '▤', weather_station: '☁', gateway: '⌁',
}
const SOILS = ['Loam', 'Clay loam', 'Sandy loam', 'Clay', 'Sand', 'Silt loam', 'Potting substrate']
const DEFAULT_VIEW = { center: { lat: 38.3, lng: 23.2 }, zoom: 7 }

function browserTz(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

function timezones(): string[] {
  const f = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf
  const list = f ? f('timeZone') : ['UTC', 'Europe/Athens', 'Europe/London', 'Europe/Berlin', 'America/New_York']
  return list.includes('UTC') ? list : ['UTC', ...list]
}

function emptyDraft(): Draft {
  return { step: 0, name: '', timezone: browserTz(), description: '', view: null, boundary: [], zones: [], devices: [] }
}

function loadDraft(): Draft {
  try {
    const raw = localStorage.getItem(STORE_KEY)
    if (raw) return { ...emptyDraft(), ...JSON.parse(raw) }
  } catch {
    /* ignore */
  }
  return emptyDraft()
}

const uid = () => Math.random().toString(36).slice(2, 10)
const toLL = (p: LatLng): [number, number] => [p.lat, p.lng]

export function deviceGlyphIcon(type: DeviceType, opts: { source?: Source; selected?: boolean; draggable?: boolean; status?: string; dark?: boolean } = {}) {
  const big = type === 'pump' || type === 'tank' || type === 'gateway' || type === 'weather_station'
  const touch = typeof matchMedia !== 'undefined' && matchMedia('(pointer: coarse)').matches
  const size = (big ? 26 : 22) + (touch ? 8 : 0)
  const real = opts.source === 'external'
  const ring = real ? '#0f766e' : '#7c3aed'
  const html = `<div style="width:${size}px;height:${size}px;border-radius:${type === 'valve' ? '4px' : '50%'};background:#fff;border:2.5px ${real ? 'solid' : 'dashed'} ${ring};display:flex;align-items:center;justify-content:center;font:700 ${big ? 13 : 11}px/1 Inter,system-ui,sans-serif;color:#1f2937;box-shadow:${opts.selected ? '0 0 0 3px #f59e0b' : '0 1px 3px rgba(0,0,0,.45)'};${opts.draggable ? 'cursor:move;' : ''}">${GLYPH[type]}</div>`
  return L.divIcon({ html, className: 'map-marker', iconSize: [size, size], iconAnchor: [size / 2, size / 2] })
}

const vertexIcon = L.divIcon({ html: '<div style="width:12px;height:12px;border-radius:50%;background:#f59e0b;border:2px solid #fff;box-shadow:0 0 2px rgba(0,0,0,.6)"></div>', className: 'map-marker', iconSize: [12, 12], iconAnchor: [6, 6] })

// ---------------------------------------------------------------------- map helpers
function MapEvents({ onClick, onView }: { onClick?: (p: LatLng) => void; onView: (v: { center: LatLng; zoom: number }) => void }) {
  const map = useMapEvents({
    click(e) {
      onClick?.({ lat: e.latlng.lat, lng: e.latlng.lng })
    },
    moveend() {
      const c = map.getCenter()
      onView({ center: { lat: c.lat, lng: c.lng }, zoom: map.getZoom() })
    },
  })
  return null
}

interface SearchHit {
  display_name: string
  lat: string
  lon: string
  boundingbox?: [string, string, string, string]
}

function PlaceSearch({ map }: { map: L.Map | null }) {
  const [q, setQ] = useState('')
  const [hits, setHits] = useState<SearchHit[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const toast = useStore((s) => s.toast)
  const go = (lat: number, lng: number, zoom = 17) => map?.flyTo([lat, lng], zoom, { duration: 1.2 })
  const search = async (e: React.FormEvent) => {
    e.preventDefault()
    setError('')
    const coords = /^\s*(-?\d+(?:\.\d+)?)\s*[,; ]\s*(-?\d+(?:\.\d+)?)\s*$/.exec(q)
    if (coords) {
      setHits(null)
      return go(parseFloat(coords[1]), parseFloat(coords[2]))
    }
    if (q.trim().length < 3) return
    setBusy(true)
    try {
      const r = await fetch(`https://nominatim.openstreetmap.org/search?format=jsonv2&limit=6&q=${encodeURIComponent(q.trim())}`, { headers: { Accept: 'application/json' } })
      if (!r.ok) throw new Error(String(r.status))
      const data = (await r.json()) as SearchHit[]
      setHits(data)
      if (!data.length) setError(_t('No places found. Try a village or town name, or paste coordinates (e.g. 38.10, 23.70).'))
    } catch {
      setError(_t('Place search is not reachable from here. Move the map by hand or paste coordinates (e.g. 38.10, 23.70).'))
    } finally {
      setBusy(false)
    }
  }
  const locate = () => {
    if (!navigator.geolocation) return toast({ tone: 'warning', title: 'Location not available', message: 'This browser cannot share its location.' })
    navigator.geolocation.getCurrentPosition(
      (p) => go(p.coords.latitude, p.coords.longitude),
      () => toast({ tone: 'warning', title: 'Location not available', message: 'Allow location access, or search for the place instead.' }),
      { enableHighAccuracy: true, timeout: 10000 },
    )
  }
  return (
    <div className="space-y-2">
      <form onSubmit={search} className="flex gap-2">
        <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder={_t('Village, address or coordinates')} aria-label={_t('Search for a place')} />
        <Button type="submit" variant="primary" icon={<Search className="h-4 w-4" />} disabled={busy}>
          {_t('Search')}
        </Button>
      </form>
      <Button size="sm" icon={<LocateFixed className="h-4 w-4" />} onClick={locate}>
        {_t('Use my location')}
      </Button>
      {error && <p className="text-xs text-orange-700">{error}</p>}
      {hits && hits.length > 0 && (
        <ul className="max-h-56 divide-y divide-gray-100 overflow-y-auto rounded-md border border-gray-200">
          {hits.map((h, i) => (
            <li key={i}>
              <button
                type="button"
                className="w-full px-2.5 py-2 text-left text-xs hover:bg-gray-50"
                onClick={() => {
                  setHits(null)
                  if (h.boundingbox && map) {
                    const [s, n, w, e] = h.boundingbox.map(parseFloat)
                    map.flyToBounds([[s, w], [n, e]], { maxZoom: 17, duration: 1.2 })
                  } else go(parseFloat(h.lat), parseFloat(h.lon))
                }}
              >
                <MapPin className="mr-1 inline h-3.5 w-3.5 text-gray-500" />
                {h.display_name}
              </button>
            </li>
          ))}
        </ul>
      )}
      <p className="text-[11px] text-gray-500">{_t('Search by OpenStreetMap Nominatim.')}</p>
    </div>
  )
}

// ---------------------------------------------------------------------- page
export default function SetupPage() {
  const snap = useSnap()
  const isAdmin = useCan('admin')
  const navigate = useNavigate()
  const confirm = useStore((s) => s.confirm)
  const toast = useStore((s) => s.toast)
  const [d, setD] = useState<Draft>(loadDraft)
  const [map, setMap] = useState<L.Map | null>(null)
  const [layer, setLayer] = useBaseLayer()
  const [drawing, setDrawing] = useState<LatLng[] | null>(null)
  const [zoneForm, setZoneForm] = useState<{ index: number | null; zone: DraftZone } | null>(null)
  const [tool, setTool] = useState<DeviceType | null>('valve')
  const [source, setSource] = useState<Source>('simulated')
  const [selKey, setSelKey] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(d))
    } catch {
      /* ignore */
    }
  }, [d])

  const update = (patch: Partial<Draft>) => setD((x) => ({ ...x, ...patch }))
  const step = d.step
  const go = (n: number) => {
    setDrawing(null)
    setZoneForm(null)
    setSelKey(null)
    update({ step: n })
  }

  // fit the map to the boundary when entering a map step
  useEffect(() => {
    if (!map || step < 2 || step > 4 || d.boundary.length < 3) return
    map.fitBounds(L.latLngBounds(d.boundary.map(toLL)), { padding: [24, 24], maxZoom: 19 })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [map, step])

  const origin = d.boundary[0] ?? d.view?.center ?? DEFAULT_VIEW.center
  const loc = (p: LatLng): XY => toLocal(p, origin)
  const boundaryXY = useMemo(() => d.boundary.map((p) => toLocal(p, origin)), [d.boundary, origin])
  const insideFarm = (p: LatLng) => d.boundary.length < 3 || inPolygon(loc(p), boundaryXY)
  const crops = snap.crops

  const onMapClick = (p: LatLng) => {
    if (step === 2) return update({ boundary: [...d.boundary, p] })
    if (step === 3 && drawing) {
      if (!insideFarm(p)) return toast({ tone: 'warning', title: 'Outside the farm', message: 'Zone corners must be inside the farm boundary.' })
      return setDrawing([...drawing, p])
    }
    if (step === 4) {
      if (!tool) return setSelKey(null)
      if (!insideFarm(p)) return toast({ tone: 'warning', title: 'Outside the farm', message: 'Place equipment inside the farm boundary.' })
      const dev: DraftDevice = { key: uid(), type: tool, source, at: p }
      update({ devices: [...d.devices, dev] })
      setSelKey(dev.key)
    }
  }

  const addDemoDevices = () => {
    const zones = d.zones.map((z) => ({ polygon: z.polygon.map(loc), environment: z.environment }))
    const existing = d.devices.map((x) => ({ type: x.type, at: loc(x.at) }))
    const plan = demoDevicePlan(boundaryXY, zones, existing)
    if (!plan.length) return toast({ tone: 'info', title: 'Nothing to add', message: 'Every zone already has its basic equipment.' })
    update({ devices: [...d.devices, ...plan.map((p) => ({ key: uid(), type: p.type, source: 'simulated' as Source, at: toGeo(p.at, origin) }))] })
    toast({ tone: 'success', title: _t('{a} demo devices added', { a: _v(plan.length) }), message: 'They are simulated, so you can test everything now. Drag them to where the real ones are.' })
  }

  const importEarth = async (r: EarthImportResult) => {
    if ((d.boundary.length || d.zones.length || d.devices.length) && !(await confirm({ title: 'Replace what you have drawn?', message: 'The boundary, zones and equipment drawn so far in this setup are replaced by the imported ones.', confirmLabel: 'Import', tone: 'danger' }))) return
    const pts = [...r.zones.flatMap((z) => z.polygon), ...r.devices.map((x) => x.at)]
    let boundary = r.boundary
    if (!boundary) {
      // no outline in the file: a rectangle 10 m around everything
      const lat0 = Math.min(...pts.map((p) => p.lat))
      const lat1 = Math.max(...pts.map((p) => p.lat))
      const lng0 = Math.min(...pts.map((p) => p.lng))
      const lng1 = Math.max(...pts.map((p) => p.lng))
      const dLat = 10 / 110_574
      const dLng = 10 / (111_320 * Math.cos((((lat0 + lat1) / 2) * Math.PI) / 180))
      boundary = [
        { lat: lat0 - dLat, lng: lng0 - dLng },
        { lat: lat0 - dLat, lng: lng1 + dLng },
        { lat: lat1 + dLat, lng: lng1 + dLng },
        { lat: lat1 + dLat, lng: lng0 - dLng },
      ]
    }
    const o = boundary[0]
    const bXY = boundary.map((p) => toLocal(p, o))
    const near = (p: LatLng) => {
      // inside the boundary, or within 15 m of it (points drawn on the fence line)
      const q = toLocal(p, o)
      if (inPolygon(q, bXY)) return true
      const xs = bXY.map((c) => c[0])
      const ys = bXY.map((c) => c[1])
      return q[0] >= Math.min(...xs) - 15 && q[0] <= Math.max(...xs) + 15 && q[1] >= Math.min(...ys) - 15 && q[1] <= Math.max(...ys) + 15
    }
    const zones = r.zones.filter((z) => z.polygon.every(near))
    const devices = r.devices.filter((x) => near(x.at))
    update({
      boundary,
      zones: zones.map((z) => ({ ...z, soil_type: z.environment === 'greenhouse' ? 'Potting substrate' : 'Loam' })),
      devices: devices.map((x) => ({ key: uid(), type: x.type, source: r.source, at: x.at, name: x.name || undefined })),
      view: { center: boundary[0], zoom: 17 },
      step: 2,
    })
    setDrawing(null)
    setZoneForm(null)
    setSelKey(null)
    map?.fitBounds(L.latLngBounds(boundary.map(toLL)), { padding: [24, 24], maxZoom: 19 })
    const left = r.zones.length - zones.length + r.devices.length - devices.length
    toast({
      tone: left ? 'warning' : 'success',
      title: _t('Imported: {a} zones, {b} devices', { a: _v(zones.length), b: _v(devices.length) }),
      message: left ? _t('{a} items outside the farm boundary were left out.', { a: _v(left) }) : _t('Check the boundary, then the zones and equipment in the next steps.'),
    })
  }

  const finishZone = () => {
    if (!drawing || drawing.length < 3) return
    setZoneForm({ index: null, zone: { name: `${_t('Zone')} ${d.zones.length + 1}`, crop_id: crops[0]?.id ?? '', environment: 'open_field', soil_type: 'Loam', polygon: drawing } })
    setDrawing(null)
  }

  const saveZone = () => {
    if (!zoneForm) return
    const zones = [...d.zones]
    if (zoneForm.index === null) zones.push(zoneForm.zone)
    else zones[zoneForm.index] = zoneForm.zone
    update({ zones })
    setZoneForm(null)
  }

  const deviceZoneName = (dev: DraftDevice) => {
    const p = loc(dev.at)
    const z = d.zones.find((z) => inPolygon(p, z.polygon.map(loc)))
    return z?.name
  }

  const create = async () => {
    const ok = await confirm({
      title: snap.farm.is_demo ? 'Replace the demo farm?' : `Replace ${snap.farm.name}?`,
      message: 'The new farm replaces the current one, including its history, alerts and reports. Users, crop profiles and settings are kept.',
      confirmLabel: 'Create farm',
      tone: 'danger',
    })
    if (!ok) return
    setBusy(true)
    const body = {
      name: d.name.trim(),
      timezone: d.timezone,
      description: d.description,
      boundary: d.boundary,
      zones: d.zones.map((z) => ({ name: z.name, crop_id: z.crop_id, environment: z.environment, soil_type: z.soil_type, polygon: z.polygon })),
      devices: d.devices.map((x) => ({ type: x.type, source: x.source, lat: x.at.lat, lng: x.at.lng, name: x.name || null, nominal_flow_lpm: x.nominal_flow_lpm ?? null, capacity_l: x.capacity_l ?? null })),
    }
    const res = await runAction(() => api.post<{ message: string }>('/api/setup', body), { success: 'Farm created', failure: 'The farm could not be created' })
    setBusy(false)
    if (res) {
      localStorage.removeItem(STORE_KEY)
      navigate('/')
    }
  }

  if (!isAdmin)
    return (
      <div>
        <PageHeader title="Set up your farm" />
        <Card>
          <p className="text-sm text-gray-600">{_t('Only an administrator can set up a farm. Switch to the administrator in the user menu.')}</p>
        </Card>
      </div>
    )

  const canNext = [d.name.trim().length > 0, true, d.boundary.length >= 3, true, true, true][step]
  const selDev = d.devices.find((x) => x.key === selKey)
  const boundaryArea = areaHaGeo(d.boundary)
  const zoneArea = (z: DraftZone) => areaHa(z.polygon.map(loc))

  const steps = (
    <ol className="flex flex-wrap gap-1.5 text-xs" aria-label={_t('Setup steps')}>
      {STEPS.map((s, i) => (
        <li key={s}>
          <button
            type="button"
            disabled={i > step && !canNext}
            onClick={() => (i <= step || (i === step + 1 && canNext) ? go(i) : undefined)}
            aria-current={i === step ? 'step' : undefined}
            className={clsx('inline-flex items-center gap-1 rounded-full border px-2.5 py-1 font-medium', i === step ? 'border-accent bg-accent text-white' : i < step ? 'border-brand-300 bg-brand-50 text-brand-800' : 'border-gray-200 text-gray-500')}
          >
            {i < step ? <Check className="h-3 w-3" /> : <span className="num">{i + 1}</span>}
            {_t(s)}
          </button>
        </li>
      ))}
    </ol>
  )

  const nav = (
    <div className="flex items-center justify-between gap-2 border-t border-gray-100 pt-3">
      <Button icon={<ArrowLeft className="h-4 w-4" />} onClick={() => go(step - 1)} disabled={step === 0}>
        {_t('Back')}
      </Button>
      {step < STEPS.length - 1 ? (
        <Button variant="primary" onClick={() => go(step + 1)} disabled={!canNext}>
          {_t('Next')} <ArrowRight className="h-4 w-4" />
        </Button>
      ) : (
        <Button variant="primary" icon={<Check className="h-4 w-4" />} onClick={create} disabled={busy || d.boundary.length < 3}>
          {_t(busy ? 'Creating…' : 'Create farm')}
        </Button>
      )}
    </div>
  )

  // ------------------------------------------------------------ non-map steps
  if (step === 0 || step === 5) {
    return (
      <div className="mx-auto max-w-3xl">
        <PageHeader title="Set up your farm" description="Draw your farm on the map, mark its irrigation zones and place your equipment. You can test everything with simulated devices first and connect real ones later." />
        <div className="mb-4">{steps}</div>
        {step === 0 ? (
          <Card title="Farm details">
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Farm name" className="sm:col-span-2">
                <Input value={d.name} onChange={(e) => update({ name: e.target.value })} maxLength={80} placeholder={_t('e.g. Papadopoulos olive grove')} autoFocus />
              </Field>
              <Field label="Time zone" hint="Schedules run in this time zone.">
                <Select value={d.timezone} onChange={(e) => update({ timezone: e.target.value })}>
                  {timezones().map((tz) => (
                    <option key={tz} value={tz}>
                      {tz}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="Description (optional)">
                <Input value={d.description} onChange={(e) => update({ description: e.target.value })} maxLength={400} />
              </Field>
            </div>
            <div className="mt-4">{nav}</div>
          </Card>
        ) : (
          <Review d={d} zoneArea={zoneArea} boundaryArea={boundaryArea} deviceZoneName={deviceZoneName} nav={nav} cropName={(id) => crops.find((c) => c.id === id)?.name ?? id} />
        )}
        {(d.boundary.length > 0 || d.name) && (
          <p className="mt-3 text-xs text-gray-500">
            {_t('Your progress is saved in this browser.')}{' '}
            <button
              className="underline"
              onClick={async () => {
                if (await confirm({ title: 'Start over?', message: 'The farm you have drawn so far is cleared.', confirmLabel: 'Start over', tone: 'danger' })) setD(emptyDraft())
              }}
            >
              {_t('Start over')}
            </button>
          </p>
        )}
      </div>
    )
  }

  // ------------------------------------------------------------ map steps
  const view = d.view ?? DEFAULT_VIEW
  const drawingPts = step === 2 ? d.boundary : drawing ?? zoneForm?.zone.polygon ?? null

  return (
    <div className="-mx-3 -mt-4 flex h-[calc(100dvh-3.5rem-4rem)] flex-col sm:-mx-5 lg:h-[calc(100dvh-3.5rem)] lg:flex-row">
      <aside className="max-h-[48%] shrink-0 overflow-y-auto border-b border-gray-200 bg-surface p-3 lg:max-h-none lg:w-96 lg:border-r lg:border-b-0 lg:p-4">
        <h1 className="mb-2 text-base font-semibold">{_t('Set up your farm')}</h1>
        <div className="mb-3">{steps}</div>

        {step === 1 && (
          <div className="space-y-3">
            <p className="text-sm text-gray-600">{_t('Find your farm on the map: search for the nearest village or address, or use your location. Then zoom in until you can see your fields.')}</p>
            <PlaceSearch map={map} />
            <EarthImport crops={crops} onImport={importEarth} />
          </div>
        )}

        {step === 2 && (
          <div className="space-y-3">
            <p className="text-sm text-gray-600">{_t('Click around the edge of your land to draw the farm boundary. Add a point at every corner.')}</p>
            {d.boundary.length === 0 && <EarthImport crops={crops} onImport={importEarth} />}
            <div className="rounded-md bg-gray-50 p-2 text-sm">
              {_t('{a} points', { a: _v(d.boundary.length) })} · {d.boundary.length >= 3 ? fmtArea(boundaryArea) : _t('at least 3 needed')}
            </div>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" icon={<Undo2 className="h-4 w-4" />} onClick={() => update({ boundary: d.boundary.slice(0, -1) })} disabled={!d.boundary.length}>
                {_t('Undo')}
              </Button>
              <Button size="sm" variant="ghost" icon={<Trash2 className="h-4 w-4" />} onClick={() => update({ boundary: [] })} disabled={!d.boundary.length}>
                {_t('Clear')}
              </Button>
            </div>
          </div>
        )}

        {step === 3 && (
          <div className="space-y-3">
            <p className="text-sm text-gray-600">{_t('Draw each irrigation zone (a field, plot or greenhouse watered together) and choose its crop. Zones get their own moisture targets, schedules and reports.')}</p>
            {!drawing && !zoneForm && (
              <Button variant="primary" size="sm" icon={<PenLine className="h-4 w-4" />} onClick={() => { setDrawing([]); setSelKey(null) }}>
                {_t('Draw a zone')}
              </Button>
            )}
            {drawing && (
              <div className="space-y-2 rounded-md border border-amber-300 bg-amber-50 p-2.5 text-sm">
                <p>{_t('Click the corners of the zone ({a} so far, at least 3).', { a: _v(drawing.length) })}</p>
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" icon={<Undo2 className="h-4 w-4" />} onClick={() => setDrawing(drawing.slice(0, -1))} disabled={!drawing.length}>
                    {_t('Undo')}
                  </Button>
                  <Button size="sm" icon={<X className="h-4 w-4" />} onClick={() => setDrawing(null)}>
                    {_t('Cancel')}
                  </Button>
                  <Button size="sm" variant="primary" icon={<Check className="h-4 w-4" />} onClick={finishZone} disabled={drawing.length < 3}>
                    {_t('Finish')}
                  </Button>
                </div>
              </div>
            )}
            {zoneForm && (
              <div className="space-y-2 rounded-md border border-gray-200 p-2.5">
                <div className="text-sm font-medium">{_t(zoneForm.index === null ? 'New zone' : 'Edit zone')} · {fmtArea(zoneArea(zoneForm.zone))}</div>
                <Field label="Name">
                  <Input value={zoneForm.zone.name} maxLength={60} onChange={(e) => setZoneForm({ ...zoneForm, zone: { ...zoneForm.zone, name: e.target.value } })} />
                </Field>
                <Field label="Crop">
                  <Select value={zoneForm.zone.crop_id} onChange={(e) => setZoneForm({ ...zoneForm, zone: { ...zoneForm.zone, crop_id: e.target.value } })}>
                    {crops.map((c) => (
                      <option key={c.id} value={c.id}>
                        {_tx(c.name)}
                      </option>
                    ))}
                  </Select>
                </Field>
                <div className="grid grid-cols-2 gap-2">
                  <Field label="Type">
                    <Select value={zoneForm.zone.environment} onChange={(e) => setZoneForm({ ...zoneForm, zone: { ...zoneForm.zone, environment: e.target.value as DraftZone['environment'] } })}>
                      <option value="open_field">{_t('Open field')}</option>
                      <option value="greenhouse">{_t('Greenhouse')}</option>
                    </Select>
                  </Field>
                  <Field label="Soil">
                    <Select value={zoneForm.zone.soil_type} onChange={(e) => setZoneForm({ ...zoneForm, zone: { ...zoneForm.zone, soil_type: e.target.value } })}>
                      {SOILS.map((s) => (
                        <option key={s} value={s}>
                          {_t(s)}
                        </option>
                      ))}
                    </Select>
                  </Field>
                </div>
                <div className="flex gap-2">
                  <Button size="sm" variant="primary" onClick={saveZone} disabled={!zoneForm.zone.name.trim() || !zoneForm.zone.crop_id}>
                    {_t('Save zone')}
                  </Button>
                  <Button size="sm" onClick={() => setZoneForm(null)}>
                    {_t('Cancel')}
                  </Button>
                </div>
              </div>
            )}
            <ul className="divide-y divide-gray-100 rounded-md border border-gray-200">
              {d.zones.length === 0 && <li className="p-2.5 text-sm text-gray-500">{_t('No zones yet. You can also add them later.')}</li>}
              {d.zones.map((z, i) => (
                <li key={i} className="flex items-center justify-between gap-2 p-2.5 text-sm">
                  <div className="min-w-0">
                    <div className="truncate font-medium">{z.name}</div>
                    <div className="text-xs text-gray-500">
                      {_tx(crops.find((c) => c.id === z.crop_id)?.name ?? z.crop_id)} · {_t(z.environment === 'greenhouse' ? 'Greenhouse' : 'Open field')} · {fmtArea(zoneArea(z))}
                    </div>
                  </div>
                  <div className="flex shrink-0 gap-1">
                    <Button size="sm" variant="ghost" onClick={() => setZoneForm({ index: i, zone: z })} disabled={!!drawing}>
                      {_t('Edit')}
                    </Button>
                    <Button size="sm" variant="ghost" aria-label={_t('Delete zone')} icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => update({ zones: d.zones.filter((_, j) => j !== i) })} />
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}

        {step === 4 && (
          <div className="space-y-3">
            <p className="text-sm text-gray-600">{_t('Pick a device type, then click the map where it is installed. Drag markers to adjust. Simulated devices work right away; real devices start reporting once you connect them.')}</p>
            <Button size="sm" variant="water" icon={<Sparkles className="h-4 w-4" />} onClick={addDemoDevices} className="w-full">
              {_t('Add demo devices for testing')}
            </Button>
            <div role="group" aria-label={_t('Device source')} className="grid grid-cols-2 overflow-hidden rounded-md border border-gray-300 text-xs font-medium">
              {(['simulated', 'external'] as Source[]).map((s) => (
                <button key={s} type="button" aria-pressed={source === s} onClick={() => setSource(s)} className={clsx('min-h-8 px-2 py-1.5', source === s ? (s === 'simulated' ? 'bg-violet-700 text-white' : 'bg-teal-700 text-white') : 'bg-surface text-gray-700 hover:bg-gray-50')}>
                  {_t(s === 'simulated' ? 'Simulated (for testing)' : 'Real device')}
                </button>
              ))}
            </div>
            <div className="grid grid-cols-2 gap-1.5" role="group" aria-label={_t('Device type to place')}>
              {DEVICE_TYPES.map((type) => (
                <button key={type} type="button" aria-pressed={tool === type} onClick={() => setTool(tool === type ? null : type)} className={clsx('flex min-h-9 items-center gap-2 rounded-md border px-2 py-1.5 text-left text-xs', tool === type ? 'border-accent bg-brand-50 font-semibold' : 'border-gray-200 hover:bg-gray-50')}>
                  <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-gray-400 bg-white font-bold text-gray-800">{GLYPH[type]}</span>
                  {TYPE_LABEL[type]}
                </button>
              ))}
            </div>
            {selDev ? (
              <DevicePanel
                dev={selDev}
                zoneName={deviceZoneName(selDev)}
                onChange={(patch) => update({ devices: d.devices.map((x) => (x.key === selDev.key ? { ...x, ...patch } : x)) })}
                onRemove={() => {
                  update({ devices: d.devices.filter((x) => x.key !== selDev.key) })
                  setSelKey(null)
                }}
                onClose={() => setSelKey(null)}
              />
            ) : (
              <DeviceSummary devices={d.devices} onClear={() => update({ devices: [] })} />
            )}
          </div>
        )}

        <div className="mt-4">{nav}</div>
      </aside>

      <div className="relative min-h-0 flex-1">
        <MapContainer ref={setMap} center={toLL(view.center)} zoom={view.zoom} maxZoom={21} zoomControl={false} className={clsx('h-full w-full', (step === 2 || drawing || (step === 4 && tool)) && 'cursor-crosshair')}>
          <BaseTiles layer={layer} />
          <ZoomControl position="bottomleft" zoomInTitle={_t('Zoom in')} zoomOutTitle={_t('Zoom out')} />
          <MapEvents onClick={onMapClick} onView={(v) => update({ view: v })} />
          {d.boundary.length > 0 && step !== 2 && <Polygon positions={d.boundary.map(toLL)} pathOptions={{ color: '#fbbf24', weight: 2.5, dashArray: '8 6', fillOpacity: 0.05, interactive: false }} />}
          {step >= 3 &&
            d.zones.map((z, i) => (
              <Polygon key={i + z.name + z.polygon.length} positions={z.polygon.map(toLL)} pathOptions={{ color: z.environment === 'greenhouse' ? '#a78bfa' : '#4ade80', weight: 2, fillOpacity: 0.22, interactive: false }}>
                <Tooltip permanent direction="center" className="zone-label">
                  {z.name}
                </Tooltip>
              </Polygon>
            ))}
          {drawingPts && drawingPts.length > 0 && (
            <>
              {step === 2 && drawingPts.length > 2 ? (
                <Polygon positions={drawingPts.map(toLL)} pathOptions={{ color: '#f59e0b', weight: 2.5, fillOpacity: 0.12, interactive: false }} />
              ) : (
                <Polyline positions={[...drawingPts, ...(drawingPts.length > 2 ? [drawingPts[0]] : [])].map(toLL)} pathOptions={{ color: '#f59e0b', weight: 2.5, dashArray: '6 4', interactive: false }} />
              )}
              {drawingPts.map((p, i) => (
                <Marker key={i} position={toLL(p)} icon={vertexIcon} interactive={false} />
              ))}
            </>
          )}
          {step >= 4 &&
            d.devices.map((x) => (
              <Marker
                key={x.key}
                position={toLL(x.at)}
                icon={deviceGlyphIcon(x.type, { source: x.source, selected: x.key === selKey, draggable: true })}
                draggable
                eventHandlers={{
                  click: (e) => {
                    L.DomEvent.stopPropagation(e)
                    setSelKey(x.key)
                  },
                  dragend: (e) => {
                    const p = (e.target as L.Marker).getLatLng()
                    update({ devices: d.devices.map((y) => (y.key === x.key ? { ...y, at: { lat: p.lat, lng: p.lng } } : y)) })
                  },
                }}
              >
                <Tooltip direction="top" offset={[0, -12]}>
                  {x.name || TYPE_LABEL[x.type]} · {_t(x.source === 'external' ? 'real' : 'simulated')}
                </Tooltip>
              </Marker>
            ))}
        </MapContainer>
        <div className="pointer-events-none absolute inset-x-2 top-2 z-[500] flex flex-wrap items-start justify-between gap-2">
          <BaseLayerSwitch layer={layer} onChange={setLayer} className="pointer-events-auto" />
          {step === 1 && (
            <span className="pointer-events-auto flex items-center gap-1 rounded bg-surface/95 px-2 py-1 text-xs shadow-sm">
              <Crosshair className="h-3.5 w-3.5" /> {_t('Zoom in on your land, then press Next.')}
            </span>
          )}
          {step === 4 && (
            <span className="pointer-events-auto hidden rounded bg-surface/95 px-2 py-1 text-xs shadow-sm sm:inline">
              <span className="mr-1 inline-block h-3 w-3 rounded-full border-2 border-dashed border-violet-600 align-middle" /> {_t('simulated')}
              <span className="mr-1 ml-3 inline-block h-3 w-3 rounded-full border-2 border-teal-700 align-middle" /> {_t('real')}
            </span>
          )}
        </div>
      </div>
    </div>
  )
}

function DevicePanel({ dev, zoneName, onChange, onRemove, onClose }: { dev: DraftDevice; zoneName?: string; onChange: (p: Partial<DraftDevice>) => void; onRemove: () => void; onClose: () => void }) {
  return (
    <div className="space-y-2 rounded-md border border-amber-300 p-2.5">
      <div className="flex items-center justify-between gap-2">
        <div className="text-sm font-semibold">{TYPE_LABEL[dev.type]}</div>
        <button onClick={onClose} className="rounded p-1 text-gray-500 hover:bg-gray-100" aria-label={_t('Close')}>
          <X className="h-4 w-4" />
        </button>
      </div>
      <p className="text-xs text-gray-500">{zoneName ? _t('In zone: {a}', { a: zoneName }) : _t('Not in a zone (shared equipment)')}</p>
      <Field label="Name (optional)">
        <Input value={dev.name ?? ''} maxLength={80} onChange={(e) => onChange({ name: e.target.value })} placeholder={TYPE_LABEL[dev.type]} />
      </Field>
      <Field label="Source">
        <Select value={dev.source} onChange={(e) => onChange({ source: e.target.value as Source })}>
          <option value="simulated">{_t('Simulated (for testing)')}</option>
          <option value="external">{_t('Real device')}</option>
        </Select>
      </Field>
      {dev.type === 'valve' && (
        <Field label="Design flow (L/min)" hint="From the valve's sizing or the emitters it feeds.">
          <Input type="number" min={1} max={5000} value={dev.nominal_flow_lpm ?? ''} placeholder="120" onChange={(e) => onChange({ nominal_flow_lpm: e.target.value ? Number(e.target.value) : undefined })} />
        </Field>
      )}
      {dev.type === 'tank' && (
        <Field label="Capacity (litres)">
          <Input type="number" min={1} value={dev.capacity_l ?? ''} placeholder="50000" onChange={(e) => onChange({ capacity_l: e.target.value ? Number(e.target.value) : undefined })} />
        </Field>
      )}
      <Button size="sm" variant="ghost" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={onRemove}>
        {_t('Remove')}
      </Button>
    </div>
  )
}

function DeviceSummary({ devices, onClear }: { devices: DraftDevice[]; onClear: () => void }) {
  const counts = DEVICE_TYPES.map((t) => [t, devices.filter((d) => d.type === t).length] as const).filter(([, n]) => n > 0)
  const real = devices.filter((d) => d.source === 'external').length
  if (!devices.length) return <p className="rounded-md bg-gray-50 p-2.5 text-sm text-gray-500">{_t('No equipment placed yet. You can also add it later from the map page.')}</p>
  return (
    <div className="rounded-md border border-gray-200 p-2.5 text-sm">
      <div className="mb-1 font-medium">
        {_t('{a} devices', { a: _v(devices.length) })} · {_t('{a} real, {b} simulated', { a: _v(real), b: _v(devices.length - real) })}
      </div>
      <ul className="grid grid-cols-2 gap-x-3 text-xs text-gray-600">
        {counts.map(([t, n]) => (
          <li key={t}>
            {TYPE_LABEL[t]}: <span className="num">{n}</span>
          </li>
        ))}
      </ul>
      <button className="mt-2 text-xs text-gray-500 underline" onClick={onClear}>
        {_t('Remove all')}
      </button>
    </div>
  )
}

function Review({ d, zoneArea, boundaryArea, deviceZoneName, nav, cropName }: { d: Draft; zoneArea: (z: DraftZone) => number; boundaryArea: number; deviceZoneName: (x: DraftDevice) => string | undefined; nav: React.ReactNode; cropName: (id: string) => string }) {
  const real = d.devices.filter((x) => x.source === 'external').length
  const warnings: string[] = []
  for (const z of d.zones) {
    const devs = d.devices.filter((x) => deviceZoneName(x) === z.name)
    if (!devs.some((x) => x.type === 'valve')) warnings.push(_t('{a} has no valve, so it cannot be irrigated from the app.', { a: z.name }))
    if (!devs.some((x) => x.type === 'soil_moisture_sensor')) warnings.push(_t('{a} has no soil moisture sensor, so its moisture is not monitored.', { a: z.name }))
  }
  if (d.zones.length && !d.devices.some((x) => x.type === 'flow_meter' && !deviceZoneName(x))) warnings.push(_t('No main flow meter outside the zones: leaks on the main line cannot be detected.'))
  if (!d.devices.some((x) => x.type === 'weather_station')) warnings.push(_t('No weather station: zone temperature and humidity come only from zone sensors.'))
  return (
    <Card title="Review and create">
      <div className="grid gap-3 sm:grid-cols-3">
        <div className="rounded-md bg-gray-50 p-3">
          <div className="text-xs text-gray-500">{_t('Farm')}</div>
          <div className="font-semibold">{d.name}</div>
          <div className="text-xs text-gray-500">
            {fmtArea(boundaryArea)} · {d.timezone}
          </div>
        </div>
        <div className="rounded-md bg-gray-50 p-3">
          <div className="text-xs text-gray-500">{_t('Zones')}</div>
          <div className="num text-lg font-semibold">{d.zones.length}</div>
        </div>
        <div className="rounded-md bg-gray-50 p-3">
          <div className="text-xs text-gray-500">{_t('Devices')}</div>
          <div className="num text-lg font-semibold">{d.devices.length}</div>
          <div className="text-xs text-gray-500">{_t('{a} real, {b} simulated', { a: _v(real), b: _v(d.devices.length - real) })}</div>
        </div>
      </div>
      {d.zones.length > 0 && (
        <ul className="mt-3 divide-y divide-gray-100 rounded-md border border-gray-200 text-sm">
          {d.zones.map((z, i) => (
            <li key={i} className="flex justify-between gap-2 px-3 py-2">
              <span className="font-medium">{z.name}</span>
              <span className="text-gray-500">
                {_tx(cropName(z.crop_id))} · {fmtArea(zoneArea(z))} · {_t('{a} devices', { a: _v(d.devices.filter((x) => deviceZoneName(x) === z.name).length) })}
              </span>
            </li>
          ))}
        </ul>
      )}
      {warnings.length > 0 && (
        <div className="mt-3 rounded-md border border-orange-200 bg-orange-50 p-3 text-sm text-orange-800">
          <div className="mb-1 font-medium">{_t('Worth checking (you can fix these later):')}</div>
          <ul className="list-disc space-y-0.5 pl-5">
            {warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        </div>
      )}
      {real > 0 && (
        <div className="mt-3 rounded-md border border-teal-200 bg-teal-50 p-3 text-sm text-teal-900">
          <div className="font-medium">{_t('Connecting your {a} real devices', { a: _v(real) })}</div>
          <p className="mt-1">
            {_t('After you create the farm, open Settings → Connect devices for the farm’s device key and ready-to-use examples (HTTP, ESP32). Real devices show “waiting for first reading” until they report.')}
          </p>
          {ENGINE && <p className="mt-1 font-medium">{_t('This copy of the app runs only in your browser, so real devices cannot reach it. Install the server version to connect them (see the README).')}</p>}
        </div>
      )}
      <p className="mt-3 text-sm text-gray-600">
        <Badge tone="orange">{_t('Replaces the current farm')}</Badge> {_t('Its history, alerts and reports are removed. Users, crop profiles and settings are kept.')}
      </p>
      <div className="mt-4">{nav}</div>
    </Card>
  )
}
