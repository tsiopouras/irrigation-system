import clsx from 'clsx'
import { CircleAlert, CircleCheck, Info, OctagonAlert, TriangleAlert, X } from 'lucide-react'
import { useEffect, type ReactNode } from 'react'
import { HEALTH_LABEL, HEALTH_MEANING, SEVERITY_LABEL } from '../lib/format'
import { tx } from '../lib/i18n'
import { useStore } from '../lib/store'
import type { Health, Severity, Thresholds } from '../lib/types'

// ---------------------------------------------------------------- tone helpers
export const HEALTH_TONE: Record<Health, { text: string; bg: string; dot: string; border: string; hex: string }> = {
  ok: { text: 'text-brand-700', bg: 'bg-brand-50', dot: 'bg-brand-500', border: 'border-brand-200', hex: '#2f7a4a' },
  warning: { text: 'text-orange-700', bg: 'bg-orange-50', dot: 'bg-warn', border: 'border-orange-200', hex: '#ea7a0c' },
  critical: { text: 'text-red-700', bg: 'bg-red-50', dot: 'bg-danger', border: 'border-red-200', hex: '#dc2626' },
  offline: { text: 'text-gray-600', bg: 'bg-gray-100', dot: 'bg-gray-400', border: 'border-gray-300', hex: '#9ca3af' },
  unknown: { text: 'text-gray-500', bg: 'bg-gray-50', dot: 'bg-gray-300', border: 'border-gray-200', hex: '#d1d5db' },
}

/** Tone for a health value; unknown values fall back to the neutral 'unknown' tone. */
export const toneOf = (h: string) => HEALTH_TONE[h as Health] ?? HEALTH_TONE.unknown

export const SEVERITY_TONE: Record<Severity, Health> = { info: 'unknown', warning: 'warning', critical: 'critical' }

// ---------------------------------------------------------------- layout primitives
export function Card({ title, subtitle, actions, children, className, bodyClass, id }: {
  title?: ReactNode
  subtitle?: ReactNode
  actions?: ReactNode
  children?: ReactNode
  className?: string
  bodyClass?: string
  id?: string
}) {
  return (
    <section id={id} className={clsx('rounded-lg border border-gray-200 bg-surface shadow-xs', className)}>
      {(title || actions) && (
        <header className="flex flex-wrap items-start justify-between gap-2 border-b border-gray-100 px-4 py-3">
          <div className="min-w-0">
            {title && <h2 className="text-sm font-semibold text-gray-900">{tx(title)}</h2>}
            {subtitle && <p className="mt-0.5 text-xs text-gray-500">{tx(subtitle)}</p>}
          </div>
          {actions && <div className="flex max-w-full min-w-0 flex-wrap items-center gap-2">{actions}</div>}
        </header>
      )}
      <div className={clsx('p-4', bodyClass)}>{children}</div>
    </section>
  )
}

export function PageHeader({ title, description, actions }: { title: string; description?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 className="text-xl font-semibold text-gray-900">{tx(title)}</h1>
        {description && <p className="mt-1 max-w-3xl text-sm text-gray-500">{tx(description)}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  )
}

export function Badge({ tone = 'gray', children, className, title }: {
  tone?: 'gray' | 'green' | 'orange' | 'red' | 'blue' | 'purple'
  children: ReactNode
  className?: string
  title?: string
}) {
  const tones = {
    gray: 'bg-gray-100 text-gray-700 ring-gray-200',
    green: 'bg-brand-50 text-brand-700 ring-brand-200',
    orange: 'bg-orange-50 text-orange-700 ring-orange-200',
    red: 'bg-red-50 text-red-700 ring-red-200',
    blue: 'bg-water-50 text-water-700 ring-water-100',
    purple: 'bg-violet-50 text-violet-700 ring-violet-200',
  }
  return (
    <span title={tx(title)} className={clsx('inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded px-1.5 py-0.5 text-xs font-medium ring-1 ring-inset', tones[tone], className)}>
      {tx(children)}
    </span>
  )
}

export function HealthBadge({ status, label }: { status: Health; label?: string }) {
  const tone = { ok: 'green', warning: 'orange', critical: 'red', offline: 'gray', unknown: 'gray' }[status] as 'green'
  return (
    <Badge tone={tone} title={HEALTH_MEANING[status]}>
      <span className={clsx('h-1.5 w-1.5 rounded-full', toneOf(status).dot)} />
      {tx(label ?? HEALTH_LABEL[status])}
    </Badge>
  )
}

export function SeverityBadge({ severity }: { severity: Severity }) {
  const tone = { info: 'blue', warning: 'orange', critical: 'red' }[severity] as 'blue'
  return <Badge tone={tone}>{SEVERITY_LABEL[severity]}</Badge>
}

export function SeverityIcon({ severity, className }: { severity: Severity | Health; className?: string }) {
  if (severity === 'critical') return <OctagonAlert className={clsx('text-red-600', className)} />
  if (severity === 'warning') return <TriangleAlert className={clsx('text-orange-500', className)} />
  if (severity === 'ok') return <CircleCheck className={clsx('text-brand-500', className)} />
  if (severity === 'offline') return <CircleAlert className={clsx('text-gray-500', className)} />
  return <Info className={clsx('text-water-500', className)} />
}

export function StatusDot({ status, className }: { status: Health; className?: string }) {
  return <span className={clsx('inline-block h-2 w-2 shrink-0 rounded-full', toneOf(status).dot, className)} />
}

export function SimTag({ real = false }: { real?: boolean }) {
  if (real) return <Badge tone="green" title="A real device that reports through the device API.">Real device</Badge>
  return <Badge tone="purple" title="This device and its readings are simulated. No real equipment is connected.">Simulated</Badge>
}

// ---------------------------------------------------------------- buttons & inputs
type ButtonProps = React.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'secondary' | 'danger' | 'ghost' | 'warning' | 'water'
  size?: 'sm' | 'md'
  icon?: ReactNode
}

export function Button({ variant = 'secondary', size = 'md', icon, className, children, ...rest }: ButtonProps) {
  const variants = {
    primary: 'bg-accent text-white hover:bg-accent-strong border-accent',
    water: 'bg-waterbtn text-white hover:bg-waterbtn-strong border-waterbtn',
    secondary: 'bg-surface text-gray-800 hover:bg-gray-50 border-gray-300',
    danger: 'bg-danger text-white hover:bg-danger-strong border-danger',
    warning: 'bg-warn text-white hover:bg-warn-strong border-warn',
    ghost: 'bg-transparent text-gray-700 hover:bg-gray-100 border-transparent',
  }
  const sizes = { sm: 'min-h-7 px-2 py-1 text-xs leading-tight gap-1', md: 'min-h-9 px-3 py-1.5 text-sm leading-tight gap-1.5' }
  return (
    <button
      {...rest}
      className={clsx(
        'inline-flex items-center justify-center rounded-md border text-center font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 focus-visible:ring-offset-surface disabled:cursor-not-allowed disabled:opacity-50',
        variants[variant],
        sizes[size],
        className,
      )}
    >
      {icon}
      {tx(children)}
    </button>
  )
}

/** Labelled form control. Use `group` when it wraps several controls (buttons, checkboxes). */
export function Field({ label, hint, children, className, group }: { label: ReactNode; hint?: ReactNode; children: ReactNode; className?: string; group?: boolean }) {
  if (group)
    return (
      <div role="group" aria-label={typeof label === 'string' ? tx(label) : undefined} className={clsx('block', className)}>
        <span className="mb-1 block text-xs font-medium text-gray-600">{tx(label)}</span>
        {children}
        {hint && <span className="mt-1 block text-xs text-gray-500">{tx(hint)}</span>}
      </div>
    )
  return (
    <label className={clsx('block', className)}>
      <span className="mb-1 block text-xs font-medium text-gray-600">{tx(label)}</span>
      {children}
      {hint && <span className="mt-1 block text-xs text-gray-500">{tx(hint)}</span>}
    </label>
  )
}

export const inputClass =
  'block max-w-full rounded-md border border-gray-300 bg-surface px-2.5 py-1.5 text-sm text-gray-900 shadow-xs focus:border-brand-500 focus:ring-2 focus:ring-brand-500/20 focus:outline-none disabled:bg-gray-50'

/** Full width unless the caller sets its own width class. */
const widthOf = (c?: string) => (c && /(^|\s)(w-|min-w-|max-w-|flex-1)/.test(c) ? '' : 'w-full')

export function Input(props: React.InputHTMLAttributes<HTMLInputElement>) {
  return <input {...props} className={clsx(inputClass, widthOf(props.className), props.className)} />
}

export function Select({ className, children, ...props }: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select {...props} className={clsx(inputClass, widthOf(className), 'pr-8', className)}>
      {children}
    </select>
  )
}

export function Segmented<T extends string>({ options, value, onChange, size = 'md' }: {
  options: { value: T; label: ReactNode }[]
  value: T
  onChange: (v: T) => void
  size?: 'sm' | 'md'
}) {
  return (
    <div className="inline-flex max-w-full overflow-x-auto rounded-md border border-gray-300 bg-surface p-0.5" role="tablist">
      {options.map((o) => (
        <button
          key={o.value}
          role="tab"
          aria-selected={o.value === value}
          onClick={() => onChange(o.value)}
          className={clsx(
            'rounded px-2.5 font-medium whitespace-nowrap transition-colors',
            size === 'sm' ? 'py-0.5 text-xs' : 'py-1 text-sm',
            o.value === value ? 'bg-accent text-white' : 'text-gray-600 hover:bg-gray-100',
          )}
        >
          {tx(o.label)}
        </button>
      ))}
    </div>
  )
}

// ---------------------------------------------------------------- data display
export function Stat({ label, value, unit, hint, icon, tone = 'default', onClick }: {
  label: ReactNode
  value: ReactNode
  unit?: string
  hint?: ReactNode
  icon?: ReactNode
  tone?: 'default' | 'water' | 'warning' | 'critical' | 'ok'
  onClick?: () => void
}) {
  const tones = {
    default: 'text-gray-900',
    water: 'text-water-700',
    warning: 'text-orange-700',
    critical: 'text-red-600',
    ok: 'text-brand-700',
  }
  const Tag = onClick ? 'button' : 'div'
  return (
    <Tag onClick={onClick} className={clsx('rounded-lg border border-gray-200 bg-surface p-3 text-left shadow-xs', onClick && 'hover:border-gray-300')}>
      <div className="flex items-center justify-between gap-2 text-xs font-medium text-gray-500">
        <span className="truncate">{tx(label)}</span>
        <span className="text-gray-500">{icon}</span>
      </div>
      <div className={clsx('num mt-1 text-xl font-semibold', tones[tone])}>
        {value}
        {unit && <span className="ml-1 text-sm font-normal text-gray-500">{tx(unit)}</span>}
      </div>
      {hint && <div className="mt-0.5 truncate text-xs text-gray-500">{tx(hint)}</div>}
    </Tag>
  )
}

/** Horizontal soil-moisture gauge showing the configured bands and the current value. */
export function MoistureBar({ value, th, compact }: { value: number | null; th: Thresholds; compact?: boolean }) {
  const pct = (v: number) => `${Math.max(0, Math.min(100, v))}%`
  const status: Health =
    value === null ? 'unknown' : value < th.moisture_critical_low ? 'critical' : value < th.moisture_low || value > th.moisture_high ? 'warning' : 'ok'
  return (
    <div>
      <div className="relative h-2 w-full overflow-hidden rounded-full bg-gray-100" title={tx(`Critical below ${th.moisture_critical_low}%, dry below ${th.moisture_low}%, high above ${th.moisture_high}%`)}>
        <div className="absolute inset-y-0 bg-red-200" style={{ left: 0, width: pct(th.moisture_critical_low) }} />
        <div className="absolute inset-y-0 bg-orange-200" style={{ left: pct(th.moisture_critical_low), width: pct(th.moisture_low - th.moisture_critical_low) }} />
        <div className="absolute inset-y-0 bg-brand-200" style={{ left: pct(th.moisture_low), width: pct(th.moisture_high - th.moisture_low) }} />
        <div className="absolute inset-y-0 bg-water-100 dark:bg-water-100" style={{ left: pct(th.moisture_high), right: 0 }} />
        {value !== null && (
          <div className={clsx('absolute top-1/2 h-3.5 w-1 -translate-x-1/2 -translate-y-1/2 rounded-sm', toneOf(status).dot)} style={{ left: pct(value) }} />
        )}
      </div>
      {!compact && (
        <div className="num mt-1 flex justify-between text-[10px] text-gray-500">
          <span>0%</span>
          <span>{tx(`target ${th.moisture_target}%`)}</span>
          <span>100%</span>
        </div>
      )}
    </div>
  )
}

export function Details({ summary = 'Technical details', children }: { summary?: ReactNode; children: ReactNode }) {
  return (
    <details className="group mt-2 rounded-md border border-gray-200 bg-gray-50 text-xs">
      <summary className="cursor-pointer select-none px-2.5 py-1.5 font-medium text-gray-600 hover:text-gray-900">{tx(summary)}</summary>
      <div className="border-t border-gray-200 px-2.5 py-2 text-gray-700">{children}</div>
    </details>
  )
}

export function KeyValue({ items }: { items: [ReactNode, ReactNode][] }) {
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm">
      {items.map(([k, v], i) => (
        <div key={i} className="contents">
          <dt className="text-gray-500">{tx(k)}</dt>
          <dd className="min-w-0 text-gray-900">{tx(v)}</dd>
        </div>
      ))}
    </dl>
  )
}

export function Empty({ children, icon }: { children: ReactNode; icon?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 py-8 text-center text-sm text-gray-500">
      {icon}
      {tx(children)}
    </div>
  )
}

// ---------------------------------------------------------------- overlays
export function Modal({ open, onClose, title, children, footer, wide }: {
  open: boolean
  onClose: () => void
  title: ReactNode
  children: ReactNode
  footer?: ReactNode
  wide?: boolean
}) {
  useEffect(() => {
    if (!open) return
    const h = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', h)
    return () => window.removeEventListener('keydown', h)
  }, [open, onClose])
  if (!open) return null
  return (
    <div className="fixed inset-0 z-[1100] flex items-end justify-center bg-black/50 p-0 sm:items-center sm:p-4" onMouseDown={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        className={clsx('flex max-h-[92vh] w-full flex-col rounded-t-xl bg-surface shadow-xl sm:rounded-xl', wide ? 'sm:max-w-2xl' : 'sm:max-w-md')}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-gray-100 px-4 py-3">
          <h2 className="text-base font-semibold">{tx(title)}</h2>
          <button onClick={onClose} className="rounded p-1 text-gray-500 hover:bg-gray-100" aria-label={tx('Close')}>
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="overflow-y-auto px-4 py-4">{children}</div>
        {footer && <div className="flex justify-end gap-2 border-t border-gray-100 px-4 py-3">{footer}</div>}
      </div>
    </div>
  )
}

export function Drawer({ open, onClose, title, subtitle, children }: {
  open: boolean
  onClose: () => void
  title: ReactNode
  subtitle?: ReactNode
  children: ReactNode
}) {
  useEffect(() => {
    if (!open) return
    const h = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', h)
    return () => window.removeEventListener('keydown', h)
  }, [open, onClose])
  if (!open) return null
  return (
    <div className="fixed inset-0 z-[1050] flex justify-end bg-black/50" onMouseDown={onClose}>
      <aside className="flex h-full w-full max-w-xl flex-col bg-surface shadow-xl" onMouseDown={(e) => e.stopPropagation()}>
        <div className="flex items-start justify-between gap-3 border-b border-gray-200 px-4 py-3">
          <div className="min-w-0">
            <h2 className="truncate text-base font-semibold">{tx(title)}</h2>
            {subtitle && <div className="mt-0.5 text-xs text-gray-500">{tx(subtitle)}</div>}
          </div>
          <button onClick={onClose} className="rounded p-1 text-gray-500 hover:bg-gray-100" aria-label={tx('Close')}>
            <X className="h-5 w-5" />
          </button>
        </div>
        <div className="flex-1 overflow-y-auto p-4">{children}</div>
      </aside>
    </div>
  )
}

export function ConfirmHost() {
  const req = useStore((s) => s.confirmReq)
  const close = useStore((s) => s.closeConfirm)
  if (!req) return null
  const variant = req.tone === 'danger' ? 'danger' : req.tone === 'warning' ? 'warning' : 'primary'
  return (
    <Modal
      open
      onClose={() => close(false)}
      title={tx(req.title)}
      footer={
        <>
          <Button onClick={() => close(false)}>Cancel</Button>
          <Button variant={variant} onClick={() => close(true)} autoFocus>
            {tx(req.confirmLabel || 'Confirm')}
          </Button>
        </>
      }
    >
      <p className="text-sm text-gray-700">{tx(req.message)}</p>
      {req.details && req.details.length > 0 && (
        <ul className="mt-3 list-disc space-y-1 pl-5 text-sm text-gray-600">
          {req.details.map((d, i) => (
            <li key={i}>{tx(d)}</li>
          ))}
        </ul>
      )}
    </Modal>
  )
}

export function ToastHost() {
  const toasts = useStore((s) => s.toasts)
  const dismiss = useStore((s) => s.dismiss)
  return (
    <div className="pointer-events-none fixed right-3 bottom-20 z-[1200] flex w-[min(24rem,calc(100vw-1.5rem))] flex-col gap-2 lg:bottom-4" aria-live="polite">
      {toasts.map((t) => (
        <div
          key={t.id}
          className={clsx(
            'pointer-events-auto flex gap-2.5 rounded-lg border bg-surface p-3 shadow-lg',
            t.tone === 'error' ? 'border-red-200' : t.tone === 'warning' ? 'border-orange-200' : t.tone === 'success' ? 'border-brand-200' : 'border-gray-200',
          )}
          role={t.tone === 'error' ? 'alert' : 'status'}
        >
          {t.tone === 'error' ? (
            <OctagonAlert className="mt-0.5 h-4 w-4 shrink-0 text-red-600" />
          ) : t.tone === 'success' ? (
            <CircleCheck className="mt-0.5 h-4 w-4 shrink-0 text-brand-600" />
          ) : t.tone === 'warning' ? (
            <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-orange-500" />
          ) : (
            <Info className="mt-0.5 h-4 w-4 shrink-0 text-water-600" />
          )}
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium text-gray-900">{tx(t.title)}</div>
            {t.message && <div className="mt-0.5 text-xs text-gray-600">{tx(t.message)}</div>}
          </div>
          <button onClick={() => dismiss(t.id)} className="self-start rounded p-0.5 text-gray-500 hover:text-gray-700" aria-label={tx('Dismiss')}>
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      ))}
    </div>
  )
}
