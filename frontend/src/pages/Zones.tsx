import { LayoutGrid, List, Plus } from 'lucide-react'
import { useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { ZoneButtons } from '../components/controls'
import { Button, Card, HealthBadge, MoistureBar, PageHeader, Segmented } from '../components/ui'
import { fmtTime, litres, num, until } from '../lib/format'
import { useCan, useSnap } from '../lib/store'
import { ZoneCard, ZoneStatusBadge } from './Overview'
import { t as _t, tx as _tx, v as _v } from '../lib/i18n'

export default function Zones() {
  const snap = useSnap()
  const nav = useNavigate()
  const canEdit = useCan('manager')
  const [view, setView] = useState<'cards' | 'table'>(() => (window.innerWidth < 768 ? 'cards' : 'table'))
  return (
    <div className="space-y-4">
      <PageHeader
        title="Irrigation zones"
        description="Each zone is a group of valves and sensors watering one crop. Start, stop or pause a zone here, or open it for details."
        actions={
          <>
            <Segmented
              size="sm"
              value={view}
              onChange={setView}
              options={[
                { value: 'table', label: <List className="h-4 w-4" aria-label={_t('Table')} /> },
                { value: 'cards', label: <LayoutGrid className="h-4 w-4" aria-label={_t('Cards')} /> },
              ]}
            />
            {_tx(canEdit && (
              <Button variant="primary" icon={<Plus className="h-4 w-4" />} onClick={() => nav('/map?draw=1')}>
                {_t('New zone')}
              </Button>
            ))}
          </>
        }
      />
      {_tx(view === 'cards' ? (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
          {snap.zones.map((z) => (
            <ZoneCard key={z.id} zone={z} />
          ))}
        </div>
      ) : (
        <Card bodyClass="p-0">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[980px] text-sm">
              <thead className="bg-gray-50 text-left text-xs font-medium text-gray-500">
                <tr>
                  <th className="px-4 py-2">{_t('Zone')}</th>
                  <th className="px-3 py-2">{_t('Health')}</th>
                  <th className="px-3 py-2">{_t('Irrigation')}</th>
                  <th className="w-44 px-3 py-2">{_t('Soil moisture')}</th>
                  <th className="px-3 py-2 text-right">{_t('Flow')}</th>
                  <th className="px-3 py-2 text-right">{_t('Today')}</th>
                  <th className="px-3 py-2">{_t('Last / next')}</th>
                  <th className="px-3 py-2">{_t('Controls')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {snap.zones.map((z) => {
                  const m = z.metrics
                  const valves = snap.devices.filter((d) => d.zone_id === z.id && d.type === 'valve')
                  return (
                    <tr key={z.id} className="align-top hover:bg-gray-50">
                      <td className="px-4 py-2.5">
                        <Link to={`/zones/${z.id}`} className="font-medium text-gray-900 hover:underline">
                          {_tx(z.name)}
                        </Link>
                        <div className="text-xs text-gray-500">{_t('{a} · {b} ha · {c} valves', { a: _v(z.crop_name), b: _v(num(z.area_ha, 1)), c: _v(valves.length) })}</div>
                      </td>
                      <td className="px-3 py-2.5">
                        <HealthBadge status={m.health} />
                        {_tx(m.health !== 'ok' && <div className="mt-0.5 max-w-56 text-xs text-gray-500">{_tx(m.health_text)}</div>)}
                      </td>
                      <td className="px-3 py-2.5">
                        <ZoneStatusBadge zone={z} />
                        {_tx(z.runtime.run && <div className="num mt-0.5 text-xs text-gray-500">{_t('until {a}', { a: _v(fmtTime(z.runtime.run.ends_at)) })}</div>)}
                      </td>
                      <td className="px-3 py-2.5">
                        <div className="num mb-1 text-sm font-medium">{_tx(m.moisture === null ? 'No data' : `${num(m.moisture, 0)}%`)}</div>
                        <MoistureBar value={m.moisture} th={z.thresholds_effective} compact />
                      </td>
                      <td className="num px-3 py-2.5 text-right">{_t('{a} L/min', { a: _v(num(m.flow, 0)) })}</td>
                      <td className="num px-3 py-2.5 text-right">
                        {litres(m.litres_today)}
                        {_tx(z.daily_water_target_l ? <div className="text-xs text-gray-500">{_t('target {a}', { a: _v(litres(z.daily_water_target_l)) })}</div> : null)}
                      </td>
                      <td className="num px-3 py-2.5 text-xs text-gray-600">
                        <div>{_t('Last: {a}', { a: _v(z.runtime.last_irrigation_start ? fmtTime(z.runtime.last_irrigation_start) : '—') })}</div>
                        <div>{_t('Next: {a}', { a: _v(z.runtime.next_scheduled ? until(z.runtime.next_scheduled, snap.sim.now) : 'none') })}</div>
                      </td>
                      <td className="px-3 py-2.5">
                        <ZoneButtons zone={z} compact />
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </Card>
      ))}
    </div>
  )
}
