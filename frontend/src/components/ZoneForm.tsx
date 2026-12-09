import { useState } from 'react'
import { api } from '../lib/api'
import { runAction, useSnap } from '../lib/store'
import type { Zone } from '../lib/types'
import { Button, Field, Input, Modal, Select } from './ui'
import { t as _t, tx as _tx, v as _v } from '../lib/i18n'

export interface ZoneDraft {
  name: string
  crop_id: string
  environment: 'open_field' | 'greenhouse'
  soil_type: string
  daily_water_target_l: number | null
  thresholds: { moisture_critical_low: number | null; moisture_low: number | null; moisture_target: number | null; moisture_high: number | null }
  pressure_min_bar: number
  pressure_max_bar: number
  notes: string
  polygon?: [number, number][] | null
}

export function draftFrom(z?: Zone): ZoneDraft {
  return {
    name: z?.name ?? '',
    crop_id: z?.crop_id ?? 'other',
    environment: z?.environment ?? 'open_field',
    soil_type: z?.soil_type ?? 'Loam',
    daily_water_target_l: z?.daily_water_target_l ?? null,
    thresholds: {
      moisture_critical_low: z?.thresholds.moisture_critical_low ?? null,
      moisture_low: z?.thresholds.moisture_low ?? null,
      moisture_target: z?.thresholds.moisture_target ?? null,
      moisture_high: z?.thresholds.moisture_high ?? null,
    },
    pressure_min_bar: z?.pressure_min_bar ?? 1.8,
    pressure_max_bar: z?.pressure_max_bar ?? 4.2,
    notes: z?.notes ?? '',
  }
}

const numOrNull = (v: string) => (v.trim() === '' ? null : Number(v))

/** Create or edit a zone. Thresholds left empty use the crop profile defaults. */
export function ZoneFormModal({ open, onClose, zone, polygon, onSaved }: {
  open: boolean
  onClose: () => void
  zone?: Zone
  polygon?: [number, number][] | null
  onSaved?: (z: Zone) => void
}) {
  const snap = useSnap()
  const [d, setD] = useState<ZoneDraft>(() => draftFrom(zone))
  const [err, setErr] = useState<string | null>(null)
  const crop = snap.crops.find((c) => c.id === d.crop_id)
  const set = <K extends keyof ZoneDraft>(k: K, v: ZoneDraft[K]) => setD((x) => ({ ...x, [k]: v }))
  const setTh = (k: keyof ZoneDraft['thresholds'], v: string) => setD((x) => ({ ...x, thresholds: { ...x.thresholds, [k]: numOrNull(v) } }))

  const eff = {
    moisture_critical_low: d.thresholds.moisture_critical_low ?? crop?.moisture_critical_low ?? 0,
    moisture_low: d.thresholds.moisture_low ?? crop?.moisture_low ?? 0,
    moisture_target: d.thresholds.moisture_target ?? crop?.moisture_target ?? 0,
    moisture_high: d.thresholds.moisture_high ?? crop?.moisture_high ?? 0,
  }
  const orderOk = eff.moisture_critical_low < eff.moisture_low && eff.moisture_low < eff.moisture_target && eff.moisture_target < eff.moisture_high
  const valid = d.name.trim().length > 0 && orderOk && d.pressure_min_bar < d.pressure_max_bar

  const save = async () => {
    setErr(null)
    const body = { ...d, polygon: polygon ?? null }
    const res = await runAction(() => (zone ? api.put<Zone>(`/api/zones/${zone.id}`, body) : api.post<Zone>('/api/zones', body)), {
      success: zone ? 'Zone updated' : 'Zone created',
      failure: zone ? 'Zone could not be updated' : 'Zone could not be created',
    })
    if (res) {
      onSaved?.(res)
      onClose()
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      wide
      title={zone ? `Edit zone: ${zone.name}` : 'New irrigation zone'}
      footer={
        <>
          <Button onClick={onClose}>{_t('Cancel')}</Button>
          <Button variant="primary" onClick={save} disabled={!valid}>
            {_tx(zone ? 'Save changes' : 'Create zone')}
          </Button>
        </>
      }
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Zone name">
          <Input value={d.name} onChange={(e) => set('name', e.target.value)} maxLength={60} autoFocus />
        </Field>
        <Field label="Crop">
          <Select value={d.crop_id} onChange={(e) => set('crop_id', e.target.value)}>
            {snap.crops.map((c) => (
              <option key={c.id} value={c.id}>
                {_tx(c.name)}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Environment">
          <Select value={d.environment} onChange={(e) => set('environment', e.target.value as ZoneDraft['environment'])}>
            <option value="open_field">{_t('Open field')}</option>
            <option value="greenhouse">{_t('Greenhouse')}</option>
          </Select>
        </Field>
        <Field label="Soil type">
          <Input value={d.soil_type} onChange={(e) => set('soil_type', e.target.value)} />
        </Field>
        <Field label="Daily water target (litres)" hint="Used for consumption alerts and reports. Leave empty for none.">
          <Input type="number" min={0} value={d.daily_water_target_l ?? ''} onChange={(e) => set('daily_water_target_l', numOrNull(e.target.value))} />
        </Field>
        <div className="grid grid-cols-2 gap-2">
          <Field label="Min pressure (bar)">
            <Input type="number" step={0.1} value={d.pressure_min_bar} onChange={(e) => set('pressure_min_bar', Number(e.target.value))} />
          </Field>
          <Field label="Max pressure (bar)">
            <Input type="number" step={0.1} value={d.pressure_max_bar} onChange={(e) => set('pressure_max_bar', Number(e.target.value))} />
          </Field>
        </div>
      </div>

      <fieldset className="mt-4 rounded-md border border-gray-200 p-3">
        <legend className="px-1 text-xs font-medium text-gray-600">{_t('Soil moisture thresholds (%)')}</legend>
        <p className="mb-2 text-xs text-gray-500">{_t('Leave a field empty to use the {a} default shown as the placeholder.', { a: _v(crop?.name ?? 'crop') })}</p>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {(
            [
              ['moisture_critical_low', 'Critical below'],
              ['moisture_low', 'Dry below'],
              ['moisture_target', 'Target'],
              ['moisture_high', 'Too wet above'],
            ] as const
          ).map(([k, label]) => (
            <Field key={k} label={label}>
              <Input type="number" min={0} max={100} placeholder={String(crop?.[k] ?? '')} value={d.thresholds[k] ?? ''} onChange={(e) => setTh(k, e.target.value)} />
            </Field>
          ))}
        </div>
        {_tx(!orderOk && <p className="mt-2 text-xs text-red-600">{_t('The values must increase: critical &lt; dry &lt; target &lt; too wet.')}</p>)}
      </fieldset>

      <Field label="Notes" className="mt-3">
        <Input value={d.notes} onChange={(e) => set('notes', e.target.value)} />
      </Field>
      {_tx(!zone && <p className="mt-3 text-xs text-gray-500">{_t('Boundary: {a}. Assign valves and sensors to the zone afterwards from the Equipment or Map page.', { a: _v(polygon ? `${polygon.length} points drawn on the map` : 'not drawn') })}</p>)}
      {_tx(err && <p className="mt-2 text-sm text-red-600">{err}</p>)}
    </Modal>
  )
}
