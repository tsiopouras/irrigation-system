import clsx from 'clsx'
import { Pause, Pencil, Play, Plus, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { Link } from 'react-router-dom'
import { Badge, Button, Card, Empty, Field, Input, Modal, PageHeader, Select } from '../components/ui'
import { api } from '../lib/api'
import { ago, fmtDateTime, isoDate, until } from '../lib/format'
import { runAction, useCan, useSnap, useStore } from '../lib/store'
import type { ControlResult, Schedule, ScheduleRepeat } from '../lib/types'
import { t as _t, tx as _tx, v as _v } from '../lib/i18n'

const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']

interface Draft {
  name: string
  zone_id: string
  valve_ids: string[]
  start_time: string
  duration_min: number
  repeat: ScheduleRepeat
  enabled: boolean
  skip_if_rain: boolean
  rain_skip_mm: number
}

function ScheduleForm({ schedule, onClose }: { schedule?: Schedule; onClose: () => void }) {
  const snap = useSnap()
  const [d, setD] = useState<Draft>(() =>
    schedule
      ? { name: schedule.name, zone_id: schedule.zone_id, valve_ids: schedule.valve_ids, start_time: schedule.start_time, duration_min: schedule.duration_min, repeat: schedule.repeat, enabled: schedule.enabled, skip_if_rain: schedule.skip_if_rain, rain_skip_mm: schedule.rain_skip_mm }
      : { name: '', zone_id: snap.zones[0]?.id ?? '', valve_ids: [], start_time: '06:00', duration_min: 30, repeat: { type: 'weekly', days: [0, 2, 4], every_days: 2, start_date: isoDate(snap.sim.now) }, enabled: true, skip_if_rain: false, rain_skip_mm: 5 },
  )
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setD((x) => ({ ...x, [k]: v }))
  const setRep = (r: Partial<ScheduleRepeat>) => setD((x) => ({ ...x, repeat: { ...x.repeat, ...r } }))
  const valves = snap.devices.filter((v) => v.type === 'valve' && v.zone_id === d.zone_id)
  const valid =
    d.name.trim() &&
    d.zone_id &&
    /^([01]\d|2[0-3]):[0-5]\d$/.test(d.start_time) &&
    d.duration_min >= 1 &&
    d.duration_min <= 720 &&
    (d.repeat.type !== 'weekly' || d.repeat.days.length > 0) &&
    (d.repeat.type === 'weekly' || !!d.repeat.start_date)

  const save = async () => {
    const res = await runAction(() => (schedule ? api.put(`/api/schedules/${schedule.id}`, d) : api.post('/api/schedules', d)), {
      success: schedule ? 'Schedule saved' : 'Schedule created',
      failure: 'Schedule could not be saved',
    })
    if (res) onClose()
  }

  return (
    <Modal
      open
      wide
      onClose={onClose}
      title={schedule ? `Edit schedule: ${schedule.name}` : 'New irrigation schedule'}
      footer={
        <>
          <Button onClick={onClose}>{_t('Cancel')}</Button>
          <Button variant="primary" onClick={save} disabled={!valid}>
            {_t('Save schedule')}
          </Button>
        </>
      }
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Name">
          <Input value={d.name} onChange={(e) => set('name', e.target.value)} placeholder={_t('e.g. Orchard morning')} autoFocus />
        </Field>
        <Field label="Zone">
          <Select value={d.zone_id} onChange={(e) => setD((x) => ({ ...x, zone_id: e.target.value, valve_ids: [] }))}>
            {snap.zones.map((z) => (
              <option key={z.id} value={z.id}>
                {_tx(z.name)}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Start time (farm time)">
          <Input type="time" value={d.start_time} onChange={(e) => set('start_time', e.target.value)} />
        </Field>
        <Field label="Duration (minutes)">
          <Input type="number" min={1} max={720} value={d.duration_min} onChange={(e) => set('duration_min', Number(e.target.value))} />
        </Field>
        <Field label="Repeat">
          <Select value={d.repeat.type} onChange={(e) => setRep({ type: e.target.value as ScheduleRepeat['type'] })}>
            <option value="weekly">{_t('On selected weekdays')}</option>
            <option value="interval">{_t('Every few days')}</option>
            <option value="once">{_t('Once')}</option>
          </Select>
        </Field>
        {_tx(d.repeat.type === 'weekly' ? (
          <Field group label="Days">
            <div className="flex flex-wrap gap-1">
              {DAYS.map((name, i) => {
                const on = d.repeat.days.includes(i)
                return (
                  <button
                    key={name}
                    type="button"
                    onClick={() => setRep({ days: on ? d.repeat.days.filter((x) => x !== i) : [...d.repeat.days, i].sort() })}
                    className={clsx('rounded border px-2 py-1 text-xs font-medium', on ? 'border-accent bg-accent text-white' : 'border-gray-300 bg-surface text-gray-700 hover:bg-gray-50')}
                    aria-pressed={on}
                  >
                    {_t(name)}
                  </button>
                )
              })}
            </div>
          </Field>
        ) : (
          <div className="grid grid-cols-2 gap-2">
            <Field label={d.repeat.type === 'once' ? 'Date' : 'Starting'}>
              <Input type="date" value={d.repeat.start_date ?? ''} onChange={(e) => setRep({ start_date: e.target.value })} />
            </Field>
            {_tx(d.repeat.type === 'interval' && (
              <Field label="Every (days)">
                <Input type="number" min={1} max={60} value={d.repeat.every_days} onChange={(e) => setRep({ every_days: Number(e.target.value) })} />
              </Field>
            ))}
          </div>
        ))}
      </div>

      <Field group label="Valves" className="mt-3" hint="Leave all unticked to use every valve in the zone.">
        <div className="flex flex-wrap gap-x-4 gap-y-1">
          {valves.map((v) => (
            <label key={v.id} className="flex items-center gap-1.5 text-sm">
              <input
                type="checkbox"
                className="accent-brand-700"
                checked={d.valve_ids.includes(v.id)}
                onChange={(e) => set('valve_ids', e.target.checked ? [...d.valve_ids, v.id] : d.valve_ids.filter((x) => x !== v.id))}
              />
              {_tx(v.name)}
            </label>
          ))}
          {_tx(!valves.length && <span className="text-sm text-orange-700">{_t('This zone has no valves assigned.')}</span>)}
        </div>
      </Field>

      <div className="mt-4 space-y-2 rounded-md border border-gray-200 p-3">
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" className="accent-brand-700" checked={d.enabled} onChange={(e) => set('enabled', e.target.checked)} />
          {_t('Schedule is active')}
        </label>
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" className="mt-0.5 accent-brand-700" checked={d.skip_if_rain} onChange={(e) => set('skip_if_rain', e.target.checked)} />
          <span>
            {_t('Skip this run automatically when rain is expected')}
            <span className="block text-xs text-gray-500">{_t('Off by default. When off, the schedule always runs and the system only shows a recommendation.')}</span>
          </span>
        </label>
        {_tx(d.skip_if_rain && (
          <Field label="Skip when at least this much rain is forecast for the next 12 h (mm)" className="max-w-xs">
            <Input type="number" min={0} step={0.5} value={d.rain_skip_mm} onChange={(e) => set('rain_skip_mm', Number(e.target.value))} />
          </Field>
        ))}
      </div>
    </Modal>
  )
}

export default function Schedules() {
  const snap = useSnap()
  const canEdit = useCan('manager')
  const canOperate = useCan('technician')
  const confirm = useStore((s) => s.confirm)
  const [editing, setEditing] = useState<Schedule | 'new' | null>(null)
  const [zone, setZone] = useState('all')
  const list = snap.schedules.filter((s) => zone === 'all' || s.zone_id === zone)

  const toggle = (s: Schedule) => runAction(() => api.post(`/api/schedules/${s.id}/${s.enabled ? 'pause' : 'resume'}`), { success: s.enabled ? 'Schedule paused' : 'Schedule resumed' })
  const remove = async (s: Schedule) => {
    if (!(await confirm({ title: `Delete ${s.name}?`, message: 'The schedule is removed permanently. Past runs stay in the history.', confirmLabel: 'Delete', tone: 'danger' }))) return
    await runAction(() => api.del(`/api/schedules/${s.id}`), { success: 'Schedule deleted' })
  }
  const runNow = async (s: Schedule) => {
    if (!(await confirm({ title: `Run ${s.name} now?`, message: `${s.zone_name} will be irrigated for ${s.duration_min} minutes, outside the schedule.`, confirmLabel: 'Start now' }))) return
    await runAction(() => api.post<ControlResult>(`/api/control/zones/${s.zone_id}/start`, { confirm: true, duration_min: s.duration_min, valve_ids: s.valve_ids.length ? s.valve_ids : undefined }), { success: `${s.zone_name}: irrigation started` })
  }

  return (
    <div className="space-y-4">
      <PageHeader
        title="Irrigation schedules"
        description="Schedules run on the farm clock (here: the simulation clock). The weather never cancels a run unless you tick “skip when rain is expected” on that schedule."
        actions={
          <>
            <Select className="w-auto" value={zone} onChange={(e) => setZone(e.target.value)} aria-label={_t('Zone')}>
              <option value="all">{_t('All zones')}</option>
              {snap.zones.map((z) => (
                <option key={z.id} value={z.id}>
                  {_tx(z.name)}
                </option>
              ))}
            </Select>
            {_tx(canEdit && (
              <Button variant="primary" icon={<Plus className="h-4 w-4" />} onClick={() => setEditing('new')}>
                {_t('New schedule')}
              </Button>
            ))}
          </>
        }
      />
      <Card bodyClass="p-0">
        {_tx(list.length === 0 ? (
          <Empty>{_t('No schedules yet.')}</Empty>
        ) : (
          <div className="overflow-x-auto">
            <table className="stack w-full min-w-[880px] text-sm">
              <thead className="bg-gray-50 text-left text-xs font-medium text-gray-500">
                <tr>
                  <th className="px-4 py-2">{_t('Schedule')}</th>
                  <th className="px-3 py-2">{_t('When')}</th>
                  <th className="px-3 py-2">{_t('Weather rule')}</th>
                  <th className="px-3 py-2">{_t('Next run')}</th>
                  <th className="px-3 py-2">{_t('Last run')}</th>
                  <th className="px-3 py-2 text-right">{_t('Actions')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {list.map((s) => {
                  const z = snap.zones.find((x) => x.id === s.zone_id)
                  return (
                    <tr key={s.id} className={clsx('align-top', !s.enabled && 'bg-gray-50/60')}>
                      <td className="px-4 py-2.5">
                        <div className="flex items-center gap-2">
                          <span className="font-medium text-gray-900">{_tx(s.name)}</span>
                          {_tx(s.enabled ? <Badge tone="green">{_t('Active')}</Badge> : <Badge>{_t('Paused')}</Badge>)}
                          {_tx(z?.runtime.paused && <Badge tone="orange">{_t('Zone paused')}</Badge>)}
                        </div>
                        <Link to={`/zones/${s.zone_id}`} className="text-xs text-water-700 hover:underline">
                          {_tx(s.zone_name)}
                        </Link>
                        <span className="text-xs text-gray-500"> · {_tx(s.valve_ids.length ? s.valve_ids.join(', ') : 'all valves')}</span>
                      </td>
                      <td className="px-3 py-2.5" data-l={_t('When')}>
                        <div>
                          {_tx(s.repeat_text)}{' '}{_t('at')}{' '}<b className="num">{s.start_time}</b>
                        </div>
                        <div className="text-xs text-gray-500">{_t('{a} minutes', { a: _v(s.duration_min) })}</div>
                      </td>
                      <td className="px-3 py-2.5 text-xs text-gray-600" data-l={_t('Weather rule')}>{_tx(s.skip_if_rain ? `Skips if ≥ ${s.rain_skip_mm} mm rain expected` : 'Always runs')}</td>
                      <td className="num px-3 py-2.5 text-xs" data-l={_t('Next run')}>
                        {_tx(s.enabled && s.next_run ? (
                          <>
                            <div>{fmtDateTime(s.next_run)}</div>
                            <div className="text-gray-500">{until(s.next_run, snap.sim.now)}</div>
                          </>
                        ) : (
                          <span className="text-gray-500">—</span>
                        ))}
                      </td>
                      <td className="px-3 py-2.5 text-xs" data-l={_t('Last run')}>
                        {_tx(s.last_run_at ? (
                          <>
                            <div className="num">{ago(s.last_run_at, snap.sim.now)}</div>
                            <div className={clsx('max-w-56', s.last_result?.toLowerCase().includes('skip') || s.last_result?.toLowerCase().includes('fail') ? 'text-orange-700' : 'text-gray-500')}>{_tx(s.last_result)}</div>
                          </>
                        ) : (
                          <span className="text-gray-500">{_t('not run yet')}</span>
                        ))}
                      </td>
                      <td className="px-3 py-2.5">
                        <div className="flex justify-end gap-1">
                          {_tx(canOperate && (
                            <>
                              <Button size="sm" variant="ghost" onClick={() => runNow(s)} disabled={!!z?.runtime.run || z?.runtime.paused} title={_t('Run once now')}>
                                {_t('Run now')}
                              </Button>
                              <Button size="sm" variant="ghost" icon={s.enabled ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />} onClick={() => toggle(s)}>
                                {_tx(s.enabled ? 'Pause' : 'Resume')}
                              </Button>
                            </>
                          ))}
                          {_tx(canEdit && (
                            <>
                              <Button size="sm" variant="ghost" icon={<Pencil className="h-3.5 w-3.5" />} onClick={() => setEditing(s)} aria-label={_t('Edit')} />
                              <Button size="sm" variant="ghost" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => remove(s)} aria-label={_t('Delete')} />
                            </>
                          ))}
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        ))}
      </Card>
      {_tx(editing && <ScheduleForm schedule={editing === 'new' ? undefined : editing} onClose={() => setEditing(null)} />)}
    </div>
  )
}
