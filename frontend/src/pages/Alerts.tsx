import { BellOff, Search } from 'lucide-react'
import { useMemo, useState } from 'react'
import { useHistory } from '../components/charts'
import { AlertItem } from '../components/feed'
import { Card, Empty, Field, Input, PageHeader, Segmented, Select, Stat } from '../components/ui'
import { dayStartInTz, isoDate } from '../lib/format'
import { useSnap } from '../lib/store'
import type { Alert } from '../lib/types'
import { t as _t, tx as _tx, v as _v } from '../lib/i18n'

type StatusFilter = 'open' | 'active' | 'acknowledged' | 'resolved' | 'all'

export default function Alerts() {
  const snap = useSnap()
  const [status, setStatus] = useState<StatusFilter>('open')
  const [severity, setSeverity] = useState('all')
  const [zone, setZone] = useState('all')
  const [q, setQ] = useState('')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')

  const url = useMemo(() => {
    const p = new URLSearchParams({ limit: '300' })
    if (status !== 'all') p.set('status', status)
    if (severity !== 'all') p.set('severity', severity)
    if (zone !== 'all') p.set('zone_id', zone)
    if (q.trim()) p.set('q', q.trim())
    if (from) p.set('since', String(dayStartInTz(from, snap.sim.timezone)))
    if (to) p.set('until', String(dayStartInTz(to, snap.sim.timezone) + 86400))
    return `/api/alerts?${p}`
  }, [status, severity, zone, q, from, to, snap.sim.timezone])
  const { data, loading } = useHistory<Alert[]>(url, 3000)
  const alerts = data ?? []

  const open = snap.alerts.filter((a) => a.status !== 'resolved')
  return (
    <div className="space-y-4">
      <PageHeader
        title="Alerts"
        description="Problems detected by the monitoring engine. Repeated detections update the same alert instead of creating duplicates, and alerts close automatically once the readings have been normal for a few minutes."
      />
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat label="Critical" value={snap.alert_counts.critical} tone={snap.alert_counts.critical ? 'critical' : 'default'} onClick={() => { setStatus('open'); setSeverity('critical') }} />
        <Stat label="Warnings" value={snap.alert_counts.warning} tone={snap.alert_counts.warning ? 'warning' : 'default'} onClick={() => { setStatus('open'); setSeverity('warning') }} />
        <Stat label="Information" value={snap.alert_counts.info} onClick={() => { setStatus('open'); setSeverity('info') }} />
        <Stat label="Acknowledged" value={open.filter((a) => a.status === 'acknowledged').length} hint="being handled" onClick={() => { setStatus('acknowledged'); setSeverity('all') }} />
      </div>

      <Card bodyClass="space-y-3">
        <div className="flex flex-wrap items-end gap-3">
          <Segmented
            size="sm"
            value={status}
            onChange={setStatus}
            options={[
              { value: 'open', label: 'Unresolved' },
              { value: 'active', label: 'New' },
              { value: 'acknowledged', label: 'Acknowledged' },
              { value: 'resolved', label: 'Resolved' },
              { value: 'all', label: 'All history' },
            ]}
          />
          <div className="relative">
            <Search className="pointer-events-none absolute top-2 left-2 h-4 w-4 text-gray-500" />
            <Input className="w-48 pl-7" placeholder={_t('Search text or device ID')} value={q} onChange={(e) => setQ(e.target.value)} aria-label={_t('Search alerts')} />
          </div>
          <Select className="w-auto" value={severity} onChange={(e) => setSeverity(e.target.value)} aria-label={_t('Severity')}>
            <option value="all">{_t('All severities')}</option>
            <option value="critical">{_t('Critical')}</option>
            <option value="warning">{_t('Warning')}</option>
            <option value="info">{_t('Information')}</option>
          </Select>
          <Select className="w-auto" value={zone} onChange={(e) => setZone(e.target.value)} aria-label={_t('Zone')}>
            <option value="all">{_t('All zones')}</option>
            {snap.zones.map((z) => (
              <option key={z.id} value={z.id}>
                {_tx(z.name)}
              </option>
            ))}
          </Select>
          <Field label="From" className="w-36">
            <Input type="date" value={from} max={isoDate(snap.sim.now)} onChange={(e) => setFrom(e.target.value)} />
          </Field>
          <Field label="To" className="w-36">
            <Input type="date" value={to} max={isoDate(snap.sim.now)} onChange={(e) => setTo(e.target.value)} />
          </Field>
          {_tx((severity !== 'all' || zone !== 'all' || q || from || to) && (
            <button
              className="pb-2 text-xs font-medium text-water-700 hover:underline"
              onClick={() => {
                setSeverity('all')
                setZone('all')
                setQ('')
                setFrom('')
                setTo('')
              }}
            >
              {_t('Clear filters')}
            </button>
          ))}
        </div>
      </Card>

      {_tx(loading && !data ? (
        <div className="h-40 animate-pulse rounded-lg bg-gray-100" />
      ) : alerts.length === 0 ? (
        <Card>
          <Empty icon={<BellOff className="h-6 w-6 text-gray-500" />}>{_tx(status === 'open' ? 'No open alerts. Everything is running normally.' : 'No alerts match these filters.')}</Empty>
        </Card>
      ) : (
        <div className="space-y-2">
          <p className="text-xs text-gray-500">{_t(alerts.length === 1 ? '{n} alert' : '{n} alerts', { n: alerts.length })}
            {alerts.length >= 300 && _t(' (showing the most recent 300)')}</p>
          {alerts.map((a) => (
            <AlertItem key={a.id} alert={snap.alerts.find((x) => x.id === a.id) ?? a} />
          ))}
        </div>
      ))}
    </div>
  )
}
