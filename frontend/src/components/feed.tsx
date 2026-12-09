import clsx from 'clsx'
import { Check, CheckCheck, ChevronDown, ChevronRight, Lightbulb } from 'lucide-react'
import { useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../lib/api'
import { ago, fmtDateTime } from '../lib/format'
import { runAction, useCan, useSnap, useStore } from '../lib/store'
import type { Alert, EventItem, Recommendation } from '../lib/types'
import { Badge, Button, Details, Field, Input, Modal, SeverityBadge, SeverityIcon } from './ui'
import { t as _t, tx as _tx, v as _v } from '../lib/i18n'

export function AlertItem({ alert, compact, onChanged }: { alert: Alert; compact?: boolean; onChanged?: () => void }) {
  const snap = useSnap()
  const openDevice = useStore((s) => s.openDevice)
  const can = useCan('technician')
  const [resolveOpen, setResolveOpen] = useState(false)
  const [note, setNote] = useState('')
  const zone = snap.zones.find((z) => z.id === alert.zone_id)
  const devices = alert.device_ids.map((id) => snap.devices.find((d) => d.id === id)).filter(Boolean)
  const ack = async () => {
    await runAction(() => api.post(`/api/alerts/${alert.id}/acknowledge`), { success: 'Alert acknowledged' })
    onChanged?.()
  }
  const resolve = async () => {
    setResolveOpen(false)
    const r = await runAction(() => api.post<Alert & { condition_still_active: boolean }>(`/api/alerts/${alert.id}/resolve`, { note }), { success: 'Alert resolved' })
    if (r && r.condition_still_active)
      useStore.getState().toast({ tone: 'warning', title: 'The condition is still present', message: 'The alert was closed, but the monitoring engine still detects the problem. A new alert is raised if it clears and comes back.' })
    onChanged?.()
  }
  return (
    <div className={clsx('rounded-lg border bg-surface p-3', alert.status === 'resolved' ? 'border-gray-200 opacity-80' : alert.severity === 'critical' ? 'border-red-200' : alert.severity === 'warning' ? 'border-orange-200' : 'border-gray-200')}>
      <div className="flex gap-2.5">
        <SeverityIcon severity={alert.severity} className="mt-0.5 h-4 w-4 shrink-0" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="text-sm font-medium text-gray-900">{_tx(alert.title)}</span>
            {!compact && <SeverityBadge severity={alert.severity} />}
            {_tx(alert.status === 'acknowledged' && <Badge tone="blue">{_t('Acknowledged')}</Badge>)}
            {_tx(alert.status === 'resolved' && <Badge tone="green">{_t('Resolved')}</Badge>)}
            {_tx(alert.occurrences > 1 && <Badge title="Updated instead of creating duplicates">{_t('updated ×{a}', { a: _v(alert.occurrences) })}</Badge>)}
          </div>
          <p className={clsx('mt-1 text-sm text-gray-600', compact && 'line-clamp-2')}>{_tx(alert.description)}</p>
          {_tx(!compact && (
            <p className="mt-1.5 text-sm text-gray-800">
              <span className="font-medium">{_t('What to check:')}{' '}</span>
              {_tx(alert.suggested_action)}
            </p>
          ))}
          <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-gray-500">
            <span title={fmtDateTime(alert.created_at)}>{_t('Raised {a}', { a: _v(ago(alert.created_at, snap.sim.now)) })}</span>
            {_tx(alert.status !== 'resolved' && alert.last_seen_at - alert.created_at > 120 && <span>{_t('still present {a}', { a: _v(ago(alert.last_seen_at, snap.sim.now)) })}</span>)}
            {_tx(zone && (
              <Link to={`/zones/${zone.id}`} className="touch-link text-water-700 hover:underline">
                {_tx(zone.name)}
              </Link>
            ))}
            {devices.slice(0, 3).map((d) => (
              <button key={d!.id} onClick={() => openDevice(d!.id)} className="touch-link text-water-700 hover:underline">
                {d!.id}
              </button>
            ))}
            {_tx(alert.status === 'resolved' && alert.resolved_at && <span>{_t('Resolved {a} by {b}', { a: _v(fmtDateTime(alert.resolved_at)), b: _v(alert.resolved_by) })}</span>)}
            {_tx(alert.status === 'acknowledged' && alert.acknowledged_by && <span>{_t('Acknowledged by {a}', { a: _v(alert.acknowledged_by) })}</span>)}
          </div>
          {_tx(!compact && (
            <Details>
              <div className="space-y-1">
                <div>
                  {_t('Rule:')}{' '}<code>{alert.rule}</code>{' '}{_t('· key')}{' '}<code>{alert.key}</code>{' '}{_t('· source')}{' '}{alert.source}
                </div>
                {alert.resolution_note && <div>{_t('Resolution: {a}', { a: _v(alert.resolution_note) })}</div>}
                <pre className="overflow-x-auto whitespace-pre-wrap text-[11px]">{JSON.stringify(alert.technical, null, 1)}</pre>
              </div>
            </Details>
          ))}
        </div>
        {_tx(can && alert.status !== 'resolved' && !compact && (
          <div className="flex shrink-0 flex-col gap-1.5">
            {_tx(alert.status === 'active' && (
              <Button size="sm" icon={<Check className="h-3.5 w-3.5" />} onClick={ack}>
                {_t('Acknowledge')}
              </Button>
            ))}
            <Button size="sm" icon={<CheckCheck className="h-3.5 w-3.5" />} onClick={() => setResolveOpen(true)}>
              {_t('Resolve')}
            </Button>
          </div>
        ))}
      </div>
      <Modal
        open={resolveOpen}
        onClose={() => setResolveOpen(false)}
        title="Resolve alert"
        footer={
          <>
            <Button onClick={() => setResolveOpen(false)}>{_t('Cancel')}</Button>
            <Button variant="primary" onClick={resolve}>
              {_t('Resolve')}
            </Button>
          </>
        }
      >
        <p className="mb-3 text-sm text-gray-700">{_tx(alert.title)}</p>
        <Field label="Resolution note (optional)">
          <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder={_t('e.g. Replaced battery')} />
        </Field>
        <p className="mt-2 text-xs text-gray-500">{_t('Alerts also resolve automatically when the readings return to normal.')}</p>
      </Modal>
    </div>
  )
}

const EVENT_DOT: Record<string, string> = {
  irrigation_started: 'bg-water-500',
  irrigation_completed: 'bg-water-500',
  irrigation_stopped: 'bg-water-500',
  valve_opened: 'bg-water-500',
  valve_closed: 'bg-water-500',
  rain_started: 'bg-water-500',
  alert_raised: 'bg-warn',
  alert_escalated: 'bg-danger',
  command_failed: 'bg-danger',
  alert_resolved: 'bg-brand-500',
  device_reconnected: 'bg-brand-500',
  device_offline: 'bg-gray-400',
}

export function EventFeed({ events, limit = 12 }: { events: EventItem[]; limit?: number }) {
  const snap = useSnap()
  if (!events.length) return <p className="py-4 text-center text-sm text-gray-500">{_t('No activity yet.')}</p>
  return (
    <ol className="space-y-0">
      {events.slice(0, limit).map((e) => (
        <li key={e.id} className="relative flex gap-3 pb-3 pl-1">
          <span className={clsx('mt-1.5 h-2 w-2 shrink-0 rounded-full', e.severity === 'critical' ? 'bg-danger' : e.severity === 'warning' && !EVENT_DOT[e.type] ? 'bg-warn' : EVENT_DOT[e.type] ?? 'bg-gray-300')} />
          <div className="min-w-0 flex-1">
            <div className="flex items-baseline justify-between gap-2">
              <span className="truncate text-sm text-gray-900">{_tx(e.title)}</span>
              <time className="num shrink-0 text-xs text-gray-500" title={fmtDateTime(e.ts)}>
                {ago(e.ts, snap.sim.now)}
              </time>
            </div>
            {_tx(e.message && <p className="line-clamp-2 text-xs text-gray-500">{_tx(e.message)}</p>)}
          </div>
        </li>
      ))}
    </ol>
  )
}

export function RecommendationCard({ rec }: { rec: Recommendation }) {
  const [open, setOpen] = useState(false)
  const tone = rec.priority === 'high' ? 'border-l-orange-500' : rec.type === 'delay_rain' || rec.type === 'skip_rain' ? 'border-l-water-500' : 'border-l-brand-500'
  return (
    <div className={clsx('rounded-md border border-l-4 border-gray-200 bg-surface p-3', tone)}>
      <div className="flex items-start gap-2">
        <Lightbulb className="mt-0.5 h-4 w-4 shrink-0 text-gray-500" />
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium text-gray-900">{_tx(rec.title)}</div>
          <p className="mt-0.5 text-sm text-gray-600">{_tx(rec.message)}</p>
          <button className="mt-1.5 inline-flex items-center gap-1 text-xs font-medium text-water-700 hover:underline" onClick={() => setOpen(!open)}>
            {_tx(open ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />)}{' '}{_t('Why this recommendation?')}
          </button>
          {_tx(open && (
            <div className="mt-1.5 rounded bg-gray-50 p-2 text-xs text-gray-700">
              <ul className="list-disc space-y-0.5 pl-4">
                {rec.reasons.map((r, i) => (
                  <li key={i}>{r}</li>
                ))}
              </ul>
              <p className="mt-1.5">
                <span className="font-medium">{_t('Suggested:')}{' '}</span>
                {_tx(rec.suggested_action)}
              </p>
              <p className="mt-1.5 text-gray-500">{_t('Decision support only. It does not change schedules or valves, and is not a substitute for agronomic advice.')}</p>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
