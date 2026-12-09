import clsx from 'clsx'
import { Check, CheckCheck, ChevronDown, ChevronRight, Lightbulb } from 'lucide-react'
import { useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../lib/api'
import { ago, fmtDateTime } from '../lib/format'
import { runAction, useCan, useSnap, useStore } from '../lib/store'
import type { Alert, EventItem, Recommendation } from '../lib/types'
import { Badge, Button, Details, Field, Input, Modal, SeverityBadge, SeverityIcon } from './ui'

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
    <div className={clsx('rounded-lg border bg-white p-3', alert.status === 'resolved' ? 'border-gray-200 opacity-80' : alert.severity === 'critical' ? 'border-red-200' : alert.severity === 'warning' ? 'border-orange-200' : 'border-gray-200')}>
      <div className="flex gap-2.5">
        <SeverityIcon severity={alert.severity} className="mt-0.5 h-4 w-4 shrink-0" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="text-sm font-medium text-gray-900">{alert.title}</span>
            {!compact && <SeverityBadge severity={alert.severity} />}
            {alert.status === 'acknowledged' && <Badge tone="blue">Acknowledged</Badge>}
            {alert.status === 'resolved' && <Badge tone="green">Resolved</Badge>}
            {alert.occurrences > 1 && <Badge title="Updated instead of creating duplicates">updated ×{alert.occurrences}</Badge>}
          </div>
          <p className={clsx('mt-1 text-sm text-gray-600', compact && 'line-clamp-2')}>{alert.description}</p>
          {!compact && (
            <p className="mt-1.5 text-sm text-gray-800">
              <span className="font-medium">What to check: </span>
              {alert.suggested_action}
            </p>
          )}
          <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-gray-500">
            <span title={fmtDateTime(alert.created_at)}>Raised {ago(alert.created_at, snap.sim.now)}</span>
            {alert.status !== 'resolved' && alert.last_seen_at - alert.created_at > 120 && <span>still present {ago(alert.last_seen_at, snap.sim.now)}</span>}
            {zone && (
              <Link to={`/zones/${zone.id}`} className="text-water-700 hover:underline">
                {zone.name}
              </Link>
            )}
            {devices.slice(0, 3).map((d) => (
              <button key={d!.id} onClick={() => openDevice(d!.id)} className="text-water-700 hover:underline">
                {d!.id}
              </button>
            ))}
            {alert.status === 'resolved' && alert.resolved_at && <span>Resolved {fmtDateTime(alert.resolved_at)} by {alert.resolved_by}</span>}
            {alert.status === 'acknowledged' && alert.acknowledged_by && <span>Acknowledged by {alert.acknowledged_by}</span>}
          </div>
          {!compact && (
            <Details>
              <div className="space-y-1">
                <div>
                  Rule: <code>{alert.rule}</code> · key <code>{alert.key}</code> · source {alert.source}
                </div>
                {alert.resolution_note && <div>Resolution: {alert.resolution_note}</div>}
                <pre className="overflow-x-auto whitespace-pre-wrap text-[11px]">{JSON.stringify(alert.technical, null, 1)}</pre>
              </div>
            </Details>
          )}
        </div>
        {can && alert.status !== 'resolved' && !compact && (
          <div className="flex shrink-0 flex-col gap-1.5">
            {alert.status === 'active' && (
              <Button size="sm" icon={<Check className="h-3.5 w-3.5" />} onClick={ack}>
                Acknowledge
              </Button>
            )}
            <Button size="sm" icon={<CheckCheck className="h-3.5 w-3.5" />} onClick={() => setResolveOpen(true)}>
              Resolve
            </Button>
          </div>
        )}
      </div>
      <Modal
        open={resolveOpen}
        onClose={() => setResolveOpen(false)}
        title="Resolve alert"
        footer={
          <>
            <Button onClick={() => setResolveOpen(false)}>Cancel</Button>
            <Button variant="primary" onClick={resolve}>
              Resolve
            </Button>
          </>
        }
      >
        <p className="mb-3 text-sm text-gray-700">{alert.title}</p>
        <Field label="Resolution note (optional)">
          <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Replaced battery" />
        </Field>
        <p className="mt-2 text-xs text-gray-500">Alerts also resolve automatically when the readings return to normal.</p>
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
  alert_raised: 'bg-orange-500',
  alert_escalated: 'bg-red-600',
  command_failed: 'bg-red-600',
  alert_resolved: 'bg-brand-500',
  device_reconnected: 'bg-brand-500',
  device_offline: 'bg-gray-400',
}

export function EventFeed({ events, limit = 12 }: { events: EventItem[]; limit?: number }) {
  const snap = useSnap()
  if (!events.length) return <p className="py-4 text-center text-sm text-gray-500">No activity yet.</p>
  return (
    <ol className="space-y-0">
      {events.slice(0, limit).map((e) => (
        <li key={e.id} className="relative flex gap-3 pb-3 pl-1">
          <span className={clsx('mt-1.5 h-2 w-2 shrink-0 rounded-full', e.severity === 'critical' ? 'bg-red-600' : e.severity === 'warning' && !EVENT_DOT[e.type] ? 'bg-orange-500' : EVENT_DOT[e.type] ?? 'bg-gray-300')} />
          <div className="min-w-0 flex-1">
            <div className="flex items-baseline justify-between gap-2">
              <span className="truncate text-sm text-gray-900">{e.title}</span>
              <time className="num shrink-0 text-xs text-gray-500" title={fmtDateTime(e.ts)}>
                {ago(e.ts, snap.sim.now)}
              </time>
            </div>
            {e.message && <p className="line-clamp-2 text-xs text-gray-500">{e.message}</p>}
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
    <div className={clsx('rounded-md border border-l-4 border-gray-200 bg-white p-3', tone)}>
      <div className="flex items-start gap-2">
        <Lightbulb className="mt-0.5 h-4 w-4 shrink-0 text-gray-400" />
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium text-gray-900">{rec.title}</div>
          <p className="mt-0.5 text-sm text-gray-600">{rec.message}</p>
          <button className="mt-1.5 inline-flex items-center gap-1 text-xs font-medium text-water-700 hover:underline" onClick={() => setOpen(!open)}>
            {open ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />} Why this recommendation?
          </button>
          {open && (
            <div className="mt-1.5 rounded bg-gray-50 p-2 text-xs text-gray-700">
              <ul className="list-disc space-y-0.5 pl-4">
                {rec.reasons.map((r, i) => (
                  <li key={i}>{r}</li>
                ))}
              </ul>
              <p className="mt-1.5">
                <span className="font-medium">Suggested: </span>
                {rec.suggested_action}
              </p>
              <p className="mt-1.5 text-gray-500">Decision support only. It does not change schedules or valves, and is not a substitute for agronomic advice.</p>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
