import { Pause, Play, Power, PowerOff, Square } from 'lucide-react'
import { useState } from 'react'
import { api } from '../lib/api'
import { fmtTime, until } from '../lib/format'
import { runAction, useCan, useSnap, useStore } from '../lib/store'
import type { ControlResult, Device, Zone } from '../lib/types'
import { Button, Field, Input, Modal } from './ui'
import { t as _t, tx as _tx, v as _v } from '../lib/i18n'

function warningsFor(devs: Device[]): string[] {
  const out: string[] = []
  for (const d of devs) {
    if (d.runtime.connection === 'offline') out.push(`${d.name} is offline — the command will probably fail.`)
    else if (d.runtime.status === 'critical' || d.runtime.status === 'warning') out.push(`${d.name}: ${d.runtime.status_text}`)
  }
  return out
}

export function ValveButtons({ valve, size = 'sm' }: { valve: Device; size?: 'sm' | 'md' }) {
  const confirm = useStore((s) => s.confirm)
  const can = useCan('technician')
  const snap = useSnap()
  const zone = snap.zones.find((z) => z.id === valve.zone_id)
  const isOpen = valve.runtime.readings.position === 'open'
  const act = async (action: 'open' | 'close') => {
    const ok = await confirm({
      title: `${action === 'open' ? 'Open' : 'Close'} ${valve.name}?`,
      message:
        action === 'open'
          ? `Water will start flowing to ${zone?.name ?? 'this valve’s area'} and stay on until the valve is closed.`
          : 'Water to this valve’s area will stop.',
      confirmLabel: action === 'open' ? 'Open valve' : 'Close valve',
      tone: action === 'open' ? 'default' : 'warning',
      details: [...warningsFor([valve]), valve.source === 'external' ? 'This is a real valve: the command is sent to the device, which must confirm it.' : 'This is a simulated valve. No real equipment will move.'],
    })
    if (!ok) return
    await runAction(() => api.post<ControlResult>(`/api/control/valves/${valve.id}/${action}`, { confirm: true }), {
      success: action === 'open' ? 'Valve opened' : 'Valve closed',
      failure: `The valve did not ${action}`,
    })
  }
  if (!can) return <span className="text-xs text-gray-500">{_t('View only')}</span>
  return isOpen ? (
    <Button size={size} icon={<PowerOff className="h-3.5 w-3.5" />} onClick={() => act('close')}>
      {_t('Close')}
    </Button>
  ) : (
    <Button size={size} variant="water" icon={<Power className="h-3.5 w-3.5" />} onClick={() => act('open')} disabled={zone?.runtime.paused} title={_tx(zone?.runtime.paused ? 'Zone is paused' : undefined)}>
      {_t('Open')}
    </Button>
  )
}

export function ZoneButtons({ zone, compact }: { zone: Zone; compact?: boolean }) {
  const snap = useSnap()
  const confirm = useStore((s) => s.confirm)
  const can = useCan('technician')
  const [startOpen, setStartOpen] = useState(false)
  const [minutes, setMinutes] = useState(20)
  const valves = snap.devices.filter((d) => d.zone_id === zone.id && d.type === 'valve')
  const running = !!zone.runtime.run || zone.metrics.open_valves.length > 0
  const rec = snap.recommendations.find((r) => r.zone_id === zone.id && r.type === 'delay_rain')
  if (!can) return <span className="text-xs text-gray-500">{_t('View only (your role cannot control equipment)')}</span>
  const size = compact ? 'sm' : 'md'

  const start = async () => {
    setStartOpen(false)
    await runAction(
      () => api.post<ControlResult>(`/api/control/zones/${zone.id}/start`, { confirm: true, duration_min: minutes }),
      { success: `${zone.name}: irrigation started`, failure: `${zone.name}: irrigation could not start` },
    )
  }
  const stop = async () => {
    if (!(await confirm({ title: `Stop irrigation in ${zone.name}?`, message: 'All open valves in this zone will be closed.', confirmLabel: 'Stop irrigation', tone: 'warning', details: warningsFor(valves.filter((v) => v.runtime.readings.position === 'open')) }))) return
    await runAction(() => api.post<ControlResult>(`/api/control/zones/${zone.id}/stop`, { confirm: true }), { success: `${zone.name}: irrigation stopped` })
  }
  const pause = async () => {
    if (!(await confirm({ title: `Pause ${zone.name}?`, message: 'Running irrigation stops and scheduled runs for this zone are skipped until you resume it.', confirmLabel: 'Pause zone', tone: 'warning' }))) return
    await runAction(() => api.post<ControlResult>(`/api/control/zones/${zone.id}/pause`, { confirm: true }), { success: `${zone.name} paused` })
  }
  const resume = () => runAction(() => api.post<ControlResult>(`/api/control/zones/${zone.id}/resume`, {}), { success: `${zone.name} resumed` })

  return (
    <div className="flex flex-wrap gap-2">
      {_tx(running ? (
        <Button size={size} variant="warning" icon={<Square className="h-3.5 w-3.5" />} onClick={stop}>
          {_t('Stop')}
        </Button>
      ) : (
        <Button size={size} variant="water" icon={<Play className="h-3.5 w-3.5" />} onClick={() => setStartOpen(true)} disabled={zone.runtime.paused || !valves.length} title={_tx(zone.runtime.paused ? 'Resume the zone first' : undefined)}>
          {_t('Start irrigation')}
        </Button>
      ))}
      {_tx(zone.runtime.paused ? (
        <Button size={size} icon={<Play className="h-3.5 w-3.5" />} onClick={resume}>
          {_t('Resume zone')}
        </Button>
      ) : (
        <Button size={size} icon={<Pause className="h-3.5 w-3.5" />} onClick={pause}>
          {_t('Pause zone')}
        </Button>
      ))}
      <Modal
        open={startOpen}
        onClose={() => setStartOpen(false)}
        title={`Start irrigation — ${zone.name}`}
        footer={
          <>
            <Button onClick={() => setStartOpen(false)}>{_t('Cancel')}</Button>
            <Button variant="water" onClick={start} disabled={!(minutes >= 1 && minutes <= 720)}>{_t('Start for {a} min', { a: _v(minutes) })}</Button>
          </>
        }
      >
        <div className="space-y-3 text-sm">
          <p className="text-gray-700">{_t('{a} valve{b} will open and close automatically after the selected time (simulation clock).', { a: _v(valves.length), b: _v(valves.length !== 1 && 's') })}</p>
          <Field label="Duration (minutes)">
            <Input type="number" min={1} max={720} value={minutes} onChange={(e) => setMinutes(Number(e.target.value))} />
          </Field>
          {_tx(rec && <p className="rounded-md bg-water-50 p-2 text-water-700">{_tx(rec.title)}. {_tx(rec.message)}</p>)}
          {_tx(warningsFor(valves).length > 0 && (
            <ul className="list-disc space-y-1 rounded-md bg-orange-50 p-2 pl-6 text-orange-800">
              {warningsFor(valves).map((w, i) => (
                <li key={i}>{w}</li>
              ))}
            </ul>
          ))}
          {_tx(zone.runtime.next_scheduled && (
            <p className="text-xs text-gray-500">{_t('Next scheduled run: {a} ({b}).', { a: _v(fmtTime(zone.runtime.next_scheduled)), b: _v(until(zone.runtime.next_scheduled, snap.sim.now)) })}</p>
          ))}
          <p className="text-xs text-gray-500">{_t(valves.some((v) => v.source === 'external') ? 'Real valves in this zone receive the command and must confirm it.' : 'Simulated equipment: no real valves will move.')}</p>
        </div>
      </Modal>
    </div>
  )
}
