// "Import from Google Earth": pick a KML/KMZ file, check what each shape and placemark becomes.
import { Globe2, Upload } from 'lucide-react'
import { useRef, useState } from 'react'
import { Badge, Button, Details, Modal, Select } from './ui'
import { TYPE_LABEL } from '../lib/format'
import type { LatLng } from '../lib/geo'
import { t as _t, v as _v } from '../lib/i18n'
import { guessBoundary, guessCrop, guessDevice, isGreenhouse, readGoogleEarthFile, type KmlFeature } from '../lib/kml'
import type { DeviceType } from '../lib/types'

const DEVICE_TYPES: DeviceType[] = ['valve', 'soil_moisture_sensor', 'temperature_sensor', 'humidity_sensor', 'flow_meter', 'pressure_sensor', 'pump', 'tank', 'weather_station', 'gateway']

export interface EarthImportResult {
  boundary: LatLng[] | null
  zones: { name: string; crop_id: string; environment: 'open_field' | 'greenhouse'; polygon: LatLng[] }[]
  devices: { type: DeviceType; name: string; at: LatLng }[]
  source: 'simulated' | 'external'
}

type Role = 'boundary' | 'zone' | 'skip' | DeviceType

export function EarthImport({ crops, onImport }: { crops: { id: string; name: string }[]; onImport: (r: EarthImportResult) => void }) {
  const input = useRef<HTMLInputElement>(null)
  const [features, setFeatures] = useState<KmlFeature[] | null>(null)
  const [roles, setRoles] = useState<Record<string, Role>>({})
  const [cropOf, setCropOf] = useState<Record<string, string>>({})
  const [source, setSource] = useState<'simulated' | 'external'>('simulated')
  const [error, setError] = useState('')
  const [fileName, setFileName] = useState('')

  const pick = async (file: File | undefined) => {
    if (!file) return
    setError('')
    setFileName(file.name)
    try {
      const list = await readGoogleEarthFile(file)
      const usable = list.filter((f) => f.kind !== 'line')
      if (!usable.length) throw new Error(list.length ? _t('The file has only lines (paths), no shapes or placemarks.') : _t('No shapes or placemarks were found in the file.'))
      const polys = usable.filter((f) => f.kind === 'polygon')
      const b = guessBoundary(polys)
      const r: Record<string, Role> = {}
      const c: Record<string, string> = {}
      const cropList = crops.map((x) => ({ ...x, greek: _t(x.name) }))
      for (const f of usable) {
        if (f.kind === 'polygon') {
          r[f.id] = f.id === b ? 'boundary' : 'zone'
          c[f.id] = guessCrop(`${f.name} ${f.folder}`, cropList) ?? crops.find((x) => x.id === 'other')?.id ?? crops[0]?.id ?? ''
        } else {
          r[f.id] = guessDevice(`${f.name} ${f.folder}`) ?? 'skip'
        }
      }
      setRoles(r)
      setCropOf(c)
      setFeatures(usable)
    } catch (e) {
      setError(_t(e instanceof Error ? e.message : String(e)))
    } finally {
      if (input.current) input.current.value = ''
    }
  }

  const apply = () => {
    if (!features) return
    const zones = features.filter((f) => roles[f.id] === 'zone')
    const b = features.find((f) => roles[f.id] === 'boundary')
    onImport({
      boundary: b ? b.coords : null,
      zones: zones.map((f, i) => ({
        name: (f.name || `${_t('Zone')} ${i + 1}`).slice(0, 80),
        crop_id: cropOf[f.id],
        environment: isGreenhouse(`${f.name} ${f.folder}`) ? 'greenhouse' : 'open_field',
        polygon: f.coords,
      })),
      devices: features
        .filter((f) => f.kind === 'point' && roles[f.id] !== 'skip')
        .map((f) => ({ type: roles[f.id] as DeviceType, name: f.name.slice(0, 80), at: f.coords[0] })),
      source,
    })
    setFeatures(null)
  }

  const polys = features?.filter((f) => f.kind === 'polygon') ?? []
  const points = features?.filter((f) => f.kind === 'point') ?? []
  const nBoundary = Object.values(roles).filter((r) => r === 'boundary').length

  return (
    <div className="rounded-md border border-gray-200 p-2.5">
      <div className="flex items-center gap-2 text-sm font-medium">
        <Globe2 className="h-4 w-4 text-gray-500" /> {_t('Already drawn in Google Earth?')}
      </div>
      <p className="mt-1 text-xs text-gray-600">{_t('Import a KML or KMZ file: shapes become the farm boundary and zones, placemarks become equipment.')}</p>
      <input ref={input} type="file" accept=".kml,.kmz,application/vnd.google-earth.kml+xml,application/vnd.google-earth.kmz" className="hidden" onChange={(e) => pick(e.target.files?.[0])} />
      <Button size="sm" className="mt-2" icon={<Upload className="h-4 w-4" />} onClick={() => input.current?.click()}>
        {_t('Import from Google Earth')}
      </Button>
      {error && <p className="mt-2 text-xs text-red-700">{_t('{a} could not be read: {b}', { a: fileName, b: error })}</p>}
      <Details summary="How to save a file from Google Earth">
        <ul className="list-disc space-y-1 pl-5">
          <li>{_t('Google Earth Pro (computer): draw with Add → Polygon (fields, farm outline) and Add → Placemark (valves, pumps, sensors). Then right-click the folder in Places → Save Place As… → KMZ.')}</li>
          <li>{_t('Google Earth on the web: in Projects, draw shapes and add placemarks, then use the project menu ⋮ → Export as KML file.')}</li>
          <li>{_t('Name things so they are recognised: “Boundary” or “Farm” for the outline, the crop in a field’s name (e.g. “Olives north”), and the equipment in a placemark’s name (e.g. “Valve 1”, “Pump”, “Tank”). You can change everything before importing.')}</li>
          <li>{_t('Lines (paths) are left out. Files from other mapping tools that save KML work too.')}</li>
        </ul>
      </Details>

      <Modal
        open={!!features}
        onClose={() => setFeatures(null)}
        title={_t('Import {a}', { a: fileName })}
        wide
        footer={
          <>
            <Button onClick={() => setFeatures(null)}>{_t('Cancel')}</Button>
            <Button variant="primary" onClick={apply} disabled={nBoundary > 1 || (nBoundary === 0 && !polys.some((p) => roles[p.id] === 'zone'))}>
              {_t('Import')}
            </Button>
          </>
        }
      >
        <div className="space-y-4 text-sm">
          {nBoundary > 1 && <p className="rounded-md bg-red-50 p-2 text-red-800">{_t('Only one shape can be the farm boundary.')}</p>}
          {nBoundary === 0 && polys.length > 0 && <p className="rounded-md bg-orange-50 p-2 text-orange-900">{_t('No shape is marked as the farm boundary: a rectangle around the zones will be used. You can redraw it in the next step.')}</p>}
          {polys.length > 0 && (
            <div>
              <div className="mb-1 text-xs font-medium text-gray-600">{_t('Shapes ({a})', { a: _v(polys.length) })}</div>
              <ul className="divide-y divide-gray-100 rounded-md border border-gray-200">
                {polys.map((f) => (
                  <li key={f.id} className="grid gap-2 p-2 sm:grid-cols-[1fr_11rem_11rem] sm:items-center">
                    <div className="min-w-0">
                      <div className="truncate font-medium">{f.name || _t('(no name)')}</div>
                      <div className="truncate text-xs text-gray-500">
                        {f.folder && `${f.folder} · `}
                        {_t('{a} corners', { a: _v(f.coords.length) })}
                      </div>
                    </div>
                    <Select aria-label={_t('Use as')} value={roles[f.id]} onChange={(e) => setRoles({ ...roles, [f.id]: e.target.value as Role })}>
                      <option value="boundary">{_t('Farm boundary')}</option>
                      <option value="zone">{_t('Irrigation zone')}</option>
                      <option value="skip">{_t('Leave out')}</option>
                    </Select>
                    {roles[f.id] === 'zone' ? (
                      <Select aria-label={_t('Crop')} value={cropOf[f.id]} onChange={(e) => setCropOf({ ...cropOf, [f.id]: e.target.value })}>
                        {crops.map((c) => (
                          <option key={c.id} value={c.id}>
                            {_t(c.name)}
                          </option>
                        ))}
                      </Select>
                    ) : (
                      <span />
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {points.length > 0 && (
            <div>
              <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-medium text-gray-600">{_t('Placemarks ({a})', { a: _v(points.length) })}</span>
                <div className="inline-flex rounded-md border border-gray-300 text-xs" role="group" aria-label={_t('Equipment is')}>
                  {(['simulated', 'external'] as const).map((s) => (
                    <button key={s} type="button" aria-pressed={source === s} onClick={() => setSource(s)} className={source === s ? 'bg-accent px-2 py-1 font-medium text-white' : 'px-2 py-1 text-gray-700'}>
                      {_t(s === 'simulated' ? 'Simulated (for testing)' : 'Real devices')}
                    </button>
                  ))}
                </div>
              </div>
              <ul className="divide-y divide-gray-100 rounded-md border border-gray-200">
                {points.map((f) => (
                  <li key={f.id} className="grid gap-2 p-2 sm:grid-cols-[1fr_14rem] sm:items-center">
                    <div className="min-w-0">
                      <div className="truncate font-medium">{f.name || _t('(no name)')}</div>
                      {f.folder && <div className="truncate text-xs text-gray-500">{f.folder}</div>}
                    </div>
                    <Select aria-label={_t('Use as')} value={roles[f.id]} onChange={(e) => setRoles({ ...roles, [f.id]: e.target.value as Role })}>
                      <option value="skip">{_t('Leave out')}</option>
                      {DEVICE_TYPES.map((t) => (
                        <option key={t} value={t}>
                          {TYPE_LABEL[t]}
                        </option>
                      ))}
                    </Select>
                  </li>
                ))}
              </ul>
              <p className="mt-1 text-xs text-gray-500">
                <Badge>{_v(points.filter((p) => roles[p.id] !== 'skip').length)}</Badge> {_t('placemarks will become equipment; equipment outside the boundary is left out.')}
              </p>
            </div>
          )}
          <p className="text-xs text-gray-500">{_t('Importing replaces the boundary, zones and equipment drawn so far in this setup.')}</p>
        </div>
      </Modal>
    </div>
  )
}
