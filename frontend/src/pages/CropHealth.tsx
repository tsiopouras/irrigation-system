// Satellite crop health: Sentinel-2 NDVI per zone, a picture over the farm and the history.
import clsx from 'clsx'
import { Leaf, RefreshCw, Satellite } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { ImageOverlay, MapContainer, Polygon, Tooltip as LTooltip, ZoomControl } from 'react-leaflet'
import { Link } from 'react-router-dom'
import { CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { BaseTiles } from '../components/GeoMap'
import { seriesColor, useHistory } from '../components/charts'
import { Badge, Button, Card, Details, PageHeader, Stat } from '../components/ui'
import { api } from '../lib/api'
import { fmtDay, num } from '../lib/format'
import { toGeo, type XY } from '../lib/geo'
import { t as _t, tx as _tx, v as _v } from '../lib/i18n'
import { usePrefs } from '../lib/prefs'
import { analyse, ndviColor, NDVI_STOPS, searchScenes, type NdviResult, type Scene } from '../lib/sentinel'
import { runAction, useCan, useSnap } from '../lib/store'

interface SavedZone {
  mean: number
  p10?: number
  valid_pct: number
  weak_pct?: number
}
interface SavedScan {
  scene_id: string
  date: number
  cloud_pct: number
  satellite: string
  farm_mean: number | null
  zones: Record<string, SavedZone>
}
interface History {
  scans: SavedScan[]
  zones: Record<string, { mean: number; change?: number; prev_mean?: number; date: number }>
  drop_threshold: number
  min_valid_pct: number
}

function NdviChip({ v, className }: { v: number | null | undefined; className?: string }) {
  if (v === null || v === undefined || Number.isNaN(v)) return <span className="text-gray-500">—</span>
  const [r, g, b] = ndviColor(v)
  const light = r * 0.299 + g * 0.587 + b * 0.114 > 150
  return (
    <span className={clsx('num inline-block min-w-12 rounded px-1.5 py-0.5 text-center text-xs font-semibold', className)} style={{ background: `rgb(${r},${g},${b})`, color: light ? '#1f2937' : '#fff' }}>
      {num(v, 2)}
    </span>
  )
}

function verdict(v: number): string {
  if (v < 0.2) return 'bare soil or very sparse'
  if (v < 0.35) return 'sparse or stressed'
  if (v < 0.5) return 'moderate'
  if (v < 0.7) return 'healthy'
  return 'dense and vigorous'
}

function ScaleBar() {
  const grad = NDVI_STOPS.map(([v, [r, g, b]]) => `rgb(${r},${g},${b}) ${Math.round(((v + 0.1) / 0.9) * 100)}%`).join(', ')
  return (
    <div className="text-xs text-gray-600">
      <div className="h-2.5 rounded" style={{ background: `linear-gradient(to right, ${grad})` }} />
      <div className="mt-0.5 flex justify-between">
        <span>{_t('bare soil')}</span>
        <span>0.3</span>
        <span>0.5</span>
        <span>{_t('dense, healthy')}</span>
      </div>
    </div>
  )
}

export default function CropHealthPage() {
  const snap = useSnap()
  const canSave = useCan('manager')
  const dark = usePrefs((s) => s.dark)
  const isAdmin = useCan('admin')
  const [rev, setRev] = useState(0)
  const origin = snap.farm.geo_origin
  const { data: hist } = useHistory<History>(`/api/crop-health?limit=60&r=${rev}`, 30000)
  const [scenes, setScenes] = useState<Scene[] | null>(null)
  const [searchError, setSearchError] = useState('')
  const [sel, setSel] = useState<Scene | null>(null)
  const [result, setResult] = useState<NdviResult | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const abort = useRef<AbortController | null>(null)
  const autoPick = useRef(true) // until the user picks a pass, skip passes where the farm itself is cloudy
  const zones = snap.zones
  const boundary = snap.farm.boundary as XY[]

  const geoBoundary = useMemo(() => {
    if (!origin) return []
    const pts = boundary.length > 2 ? boundary : zones.flatMap((z) => z.polygon as XY[])
    return pts.map((p) => toGeo(p, origin))
  }, [origin, boundary, zones])

  const search = async () => {
    if (!geoBoundary.length) return
    setSearchError('')
    setScenes(null)
    try {
      const list = await searchScenes(geoBoundary)
      setScenes(list)
      const saved = new Set(hist?.scans.map((s) => s.scene_id))
      setSel((cur) => cur ?? list.find((s) => s.cloud < 30 && !saved.has(s.id)) ?? list.find((s) => s.cloud < 30) ?? list[0] ?? null)
    } catch (e) {
      setSearchError(e instanceof Error ? e.message : String(e))
    }
  }
  useEffect(() => {
    search()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [geoBoundary.length, snap.farm.id])

  useEffect(() => {
    if (!sel || !origin) return
    abort.current?.abort()
    const ctl = new AbortController()
    abort.current = ctl
    setBusy(true)
    setError('')
    setResult(null)
    analyse(sel, origin, boundary, zones.map((z) => ({ id: z.id, polygon: z.polygon as XY[] })), ctl.signal)
      .then((r) => {
        if (ctl.signal.aborted) return
        if (autoPick.current && r.cloud_pct > 50 && scenes) {
          const i = scenes.findIndex((x) => x.id === sel.id)
          const next = scenes.slice(i + 1, i + 6).find((x) => x.cloud < 40)
          if (next) {
            setSel(next)
            return
          }
        }
        autoPick.current = false
        setResult(r)
      })
      .catch((e) => {
        if (!ctl.signal.aborted) setError(e instanceof Error ? e.message : String(e))
      })
      .finally(() => !ctl.signal.aborted && setBusy(false))
    return () => ctl.abort()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sel?.id, origin?.lat, origin?.lng])

  const already = !!(result && hist?.scans.some((s) => s.scene_id === result.scene.id))
  const save = async (r: NdviResult) => {
    await runAction(
      () =>
        api.post('/api/crop-health', {
          scene_id: r.scene.id,
          date: r.scene.date,
          cloud_pct: r.cloud_pct,
          satellite: r.scene.satellite,
          farm_mean: r.farm_mean,
          zones: r.zones,
        }),
      { success: 'Saved to the crop health history', failure: 'The result could not be saved' },
    )
    setRev((n) => n + 1)
  }

  if (!origin) {
    return (
      <div>
        <PageHeader title="Crop health (satellite)" description="Vegetation index (NDVI) from the free Sentinel-2 satellites, per zone, every few days." />
        <Card>
          <p className="text-sm text-gray-700">{_t('This farm has no map location, so there are no satellite images for it. Set the farm up on the real map first (Farm setup).')}</p>
          {isAdmin && (
            <Link to="/setup" className="mt-3 inline-block text-sm font-medium text-water-700 hover:underline">
              {_t('Open farm setup')} →
            </Link>
          )}
        </Card>
      </div>
    )
  }

  const history = hist?.scans ?? []
  const chartData = history.map((s) => ({ date: s.date, ...Object.fromEntries(Object.entries(s.zones).filter(([, z]) => z.valid_pct >= (hist?.min_valid_pct ?? 50)).map(([k, z]) => [k, z.mean])) }))
  const bbox: [[number, number], [number, number]] | undefined = geoBoundary.length
    ? [[Math.min(...geoBoundary.map((p) => p.lat)), Math.min(...geoBoundary.map((p) => p.lng))], [Math.max(...geoBoundary.map((p) => p.lat)), Math.max(...geoBoundary.map((p) => p.lng))]]
    : undefined
  const center = geoBoundary.length ? { lat: geoBoundary.reduce((a, p) => a + p.lat, 0) / geoBoundary.length, lng: geoBoundary.reduce((a, p) => a + p.lng, 0) / geoBoundary.length } : origin

  return (
    <div className="space-y-4">
      <PageHeader
        title="Crop health (satellite)"
        description="Vegetation index (NDVI) from the free Sentinel-2 satellites, per zone, every few days. Weak patches show up here before they are easy to see in the field."
        actions={
          <Button icon={<RefreshCw className="h-4 w-4" />} onClick={search}>
            {_t('Look for new images')}
          </Button>
        }
      />

      <Card title="Satellite passes" subtitle={_t('Last 120 days over this farm; cloud cover is for the whole 100 km tile.')}>
        {searchError ? (
          <p className="text-sm text-red-700">{_t('The satellite archive could not be reached: {a}', { a: searchError })}</p>
        ) : scenes === null ? (
          <p className="text-sm text-gray-500">{_t('Looking for satellite images…')}</p>
        ) : scenes.length === 0 ? (
          <p className="text-sm text-gray-500">{_t('No clear enough images in the last 120 days.')}</p>
        ) : (
          <div className="flex gap-1.5 overflow-x-auto pb-1">
            {scenes.map((s) => {
              const saved = history.some((h) => h.scene_id === s.id)
              return (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => {
                    autoPick.current = false
                    setSel(s)
                  }}
                  aria-pressed={sel?.id === s.id}
                  className={clsx('min-h-11 shrink-0 rounded-md border px-2.5 py-1 text-left text-xs', sel?.id === s.id ? 'border-accent bg-accent text-white' : 'border-gray-300 bg-surface text-gray-700 hover:bg-gray-50')}
                >
                  <div className="font-medium">{fmtDay(s.date)}</div>
                  <div className={sel?.id === s.id ? 'text-white/85' : 'text-gray-500'}>
                    ☁ {Math.round(s.cloud)}%{saved ? ' · ✓' : ''}
                  </div>
                </button>
              )
            })}
          </div>
        )}
      </Card>

      <div className="grid gap-4 xl:grid-cols-[1fr_420px]">
        <Card title={sel ? _t('NDVI on {a}', { a: fmtDay(sel.date) }) : 'NDVI'} subtitle={sel ? `${sel.satellite} · ${sel.id}` : undefined} bodyClass="p-0">
          <div className="relative h-[420px] md:h-[520px]">
            <MapContainer key={snap.farm.id} {...(bbox ? { bounds: bbox } : { center: [center.lat, center.lng] as [number, number], zoom: 16 })} boundsOptions={{ padding: [24, 24] }} zoomSnap={0.25} maxZoom={19} zoomControl={false} className="h-full w-full rounded-b-lg" attributionControl>
              <BaseTiles layer="satellite" />
              <ZoomControl position="bottomleft" />
              {result && <ImageOverlay url={result.image} bounds={result.bounds} opacity={0.85} />}
              {zones.map((z) => (
                <Polygon key={z.id} positions={(z.polygon as XY[]).map((p) => { const g = toGeo(p, origin); return [g.lat, g.lng] as [number, number] })} pathOptions={{ color: '#fff', weight: 1.5, fill: false }}>
                  <LTooltip sticky>
                    {_tx(z.name)}: {result?.zones[z.id] ? num(result.zones[z.id].mean, 2) : '—'}
                  </LTooltip>
                </Polygon>
              ))}
            </MapContainer>
            {busy && (
              <div className="absolute inset-0 z-[500] flex items-center justify-center bg-black/20">
                <span className="rounded-md bg-surface px-3 py-2 text-sm shadow">{_t('Reading the satellite image…')}</span>
              </div>
            )}
            <div className="absolute right-2 top-2 z-[400] w-56 rounded-md bg-surface/95 p-2 shadow">
              <ScaleBar />
              <div className="mt-1 flex items-center gap-1.5 text-xs text-gray-600">
                <span className="inline-block h-2.5 w-4 rounded" style={{ background: 'rgba(200,200,210,0.8)' }} /> {_t('cloud or shadow')}
              </div>
            </div>
          </div>
          {error && <p className="p-3 text-sm text-red-700">{_t('The image could not be read: {a}', { a: error })}</p>}
        </Card>

        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3">
            <Stat label="Farm NDVI" value={result?.farm_mean != null ? num(result.farm_mean, 2) : '—'} icon={<Leaf className="h-4 w-4" />} hint={result?.farm_mean != null ? _t(verdict(result.farm_mean)) : undefined} tone="ok" />
            <Stat label="Clouds over the farm" value={result ? `${num(result.cloud_pct, 0)}%` : '—'} icon={<Satellite className="h-4 w-4" />} hint={result && result.cloud_pct > 50 ? _t('Too cloudy to judge') : undefined} />
          </div>
          <Card
            title="Zones"
            bodyClass="p-0"
            actions={
              result && canSave ? (
                <Button size="sm" variant={already ? 'secondary' : 'primary'} onClick={() => save(result)}>
                  {_t(already ? 'Saved ✓ (save again)' : 'Save to history')}
                </Button>
              ) : undefined
            }
          >
            <table className="w-full text-sm">
              <thead className="bg-gray-50 text-left text-xs font-medium text-gray-500">
                <tr>
                  <th className="px-3 py-2">{_t('Zone')}</th>
                  <th className="px-2 py-2">NDVI</th>
                  <th className="px-2 py-2" title={_t('Share of the zone well below its own average')}>{_t('Weak')}</th>
                  <th className="px-2 py-2" title={_t('Share of the zone free of clouds in this image')}>{_t('Cloud-free')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {zones.map((z) => {
                  const r = result?.zones[z.id]
                  const usable = r && r.valid_pct >= (hist?.min_valid_pct ?? 50)
                  // change since the clear saved image before the one shown
                  const before = usable ? [...history].reverse().find((h) => h.date < result!.scene.date - 3600 && h.zones[z.id] && h.zones[z.id].valid_pct >= (hist?.min_valid_pct ?? 50)) : undefined
                  const change = before ? r!.mean - before.zones[z.id].mean : undefined
                  return (
                    <tr key={z.id}>
                      <td className="px-3 py-1.5">
                        <Link to={`/zones/${z.id}`} className="text-water-700 hover:underline">
                          {_tx(z.name)}
                        </Link>
                      </td>
                      <td className="px-2 py-1.5">
                        <div className="flex items-center gap-1.5">
                          <NdviChip v={usable ? r!.mean : null} />
                          {change !== undefined && Math.abs(change) >= 0.02 && (
                            <span className={clsx('num text-xs', change <= -(hist?.drop_threshold ?? 0.1) ? 'font-semibold text-red-700' : change < 0 ? 'text-orange-700' : 'text-green-700')}>
                              {change > 0 ? '+' : ''}
                              {num(change, 2)}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="num px-2 py-1.5 text-xs">{usable ? <span className={r!.weak_pct >= 20 ? 'font-semibold text-orange-700' : ''}>{num(r!.weak_pct, 0)}%</span> : '—'}</td>
                      <td className="num px-2 py-1.5 text-xs text-gray-600">{r ? `${num(r.valid_pct, 0)}%` : _t('too small')}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
            {result && !canSave && <p className="border-t border-gray-100 p-2 text-xs text-gray-500">{_t('Managers and administrators can save results to the history.')}</p>}
          </Card>
          <Details summary="What NDVI means">
            <ul className="list-disc space-y-1 pl-5">
              <li>{_t('NDVI compares how much red and near-infrared light the plants reflect. Healthy leaves reflect a lot of near-infrared.')}</li>
              <li>{_t('Below 0.2: bare soil. 0.2–0.5: sparse, young or stressed crops. Above 0.6: dense, healthy canopy. Orchards with bare soil between the rows read lower than field crops.')}</li>
              <li>{_t('Each pixel is 10 × 10 m, and a new image comes every 2–5 days when it is not cloudy. Clouds and their shadows are left out.')}</li>
              <li>{_t('“Weak” is the share of the zone more than 0.15 below the zone’s own average: patches to walk and check.')}</li>
              <li>{_t('An alert is raised when a zone falls by {a} or more between two clear images.', { a: _v(num(hist?.drop_threshold ?? 0.1, 2)) })}</li>
              <li>{_t('Images: Copernicus Sentinel-2 (ESA), via Element 84 Earth Search on AWS. Free to use.')}</li>
            </ul>
          </Details>
        </div>
      </div>

      <Card title="History" subtitle={_t('{a} saved images', { a: _v(history.length) })}>
        {chartData.length >= 1 ? (
          <ResponsiveContainer width="100%" height={240}>
            <LineChart data={chartData} margin={{ top: 4, right: 8, left: -16, bottom: 0 }}>
              <CartesianGrid strokeDasharray="3 3" stroke={dark ? '#2a332f' : '#e5e7eb'} vertical={false} />
              <XAxis dataKey="date" type="number" scale="time" domain={['dataMin', 'dataMax']} tickFormatter={(d) => fmtDay(Number(d))} tick={{ fontSize: 11, fill: dark ? '#a3ada8' : '#4b5563' }} />
              <YAxis domain={[0, 1]} tick={{ fontSize: 11, fill: dark ? '#a3ada8' : '#4b5563' }} />
              <Tooltip labelFormatter={(d) => fmtDay(Number(d))} formatter={(v, n) => [num(Number(v), 2), _tx(zones.find((z) => z.id === n)?.name ?? String(n))]} contentStyle={{ background: dark ? '#161b19' : '#fff', fontSize: 12 }} />
              <Legend formatter={(n) => _tx(zones.find((z) => z.id === n)?.name ?? String(n))} wrapperStyle={{ fontSize: 12 }} />
              {zones.map((z, i) => (
                <Line key={z.id} type="monotone" dataKey={z.id} stroke={seriesColor(z.id, i)} strokeWidth={2} dot={{ r: 3 }} connectNulls isAnimationActive={false} />
              ))}
            </LineChart>
          </ResponsiveContainer>
        ) : (
          <p className="text-sm text-gray-500">{_t('No images saved yet. Pick a satellite pass above and save it to start the history.')}</p>
        )}
        {history.length > 0 && canSave && (
          <Details summary="Saved images">
            <ul className="space-y-1">
              {[...history].reverse().map((s) => (
                <li key={s.scene_id} className="flex flex-wrap items-center gap-2">
                  <span className="num">{fmtDay(s.date)}</span>
                  <Badge>{s.satellite || 'Sentinel-2'}</Badge>
                  <span className="text-gray-500">☁ {num(s.cloud_pct, 0)}%</span>
                  <NdviChip v={s.farm_mean} />
                  <button
                    type="button"
                    className="ml-auto text-red-700 hover:underline"
                    onClick={async () => {
                      await runAction(() => api.del(`/api/crop-health/${encodeURIComponent(s.scene_id)}`), { success: 'Image removed from the history' })
                      setRev((n) => n + 1)
                    }}
                  >
                    {_t('Remove')}
                  </button>
                </li>
              ))}
            </ul>
          </Details>
        )}
      </Card>
    </div>
  )
}
