import { create } from 'zustand'
import { api, ApiError, setLoginHandler } from './api'
import { ENGINE, currentFarm, engineSetFarm, startEngine } from './engine'
import { alertSound } from './sound'
import type { ControlResult, Snapshot } from './types'

export interface Toast {
  id: number
  tone: 'success' | 'error' | 'info' | 'warning'
  title: string
  message?: string
}

export interface ConfirmRequest {
  title: string
  message: string
  confirmLabel?: string
  tone?: 'default' | 'danger' | 'warning'
  details?: string[]
  resolve: (ok: boolean) => void
}

export interface Account {
  id: string
  username: string
  name: string
  email: string
  is_admin: boolean
  access: Record<string, 'admin' | 'manager' | 'technician' | 'viewer'>
  disabled: boolean
  created_at: number
  last_login: number | null
}
export interface Session {
  mode: 'open' | 'password' | 'accounts'
  required: boolean
  signed_in: boolean
  account: Account | null
  farms: string[] | null
  default: string
  browser: boolean
}

interface State {
  snap: Snapshot | null
  connected: boolean
  everConnected: boolean
  lastMessageAt: number
  userId: string
  toasts: Toast[]
  confirmReq: ConfirmRequest | null
  selectedDevice: string | null
  engineStage: string
  engineError: string | null
  engineRestored: boolean
  needLogin: boolean
  signedIn: boolean
  session: Session | null
  setSnap: (s: Snapshot) => void
  setConnected: (c: boolean) => void
  setUser: (id: string) => void
  toast: (t: Omit<Toast, 'id'>) => void
  dismiss: (id: number) => void
  confirm: (req: Omit<ConfirmRequest, 'resolve'>) => Promise<boolean>
  closeConfirm: (ok: boolean) => void
  openDevice: (id: string | null) => void
}

let toastId = 1

/** Pop up (and for critical ones, chime) when the monitoring engine raises a new warning or critical alert. */
function announceNewAlerts(prev: Snapshot | null, next: Snapshot) {
  if (!prev) return // nothing to compare on the first snapshot
  const known = new Set(prev.alerts.map((a) => a.id))
  const fresh = next.alerts.filter((a) => !known.has(a.id) && a.status === 'active' && a.severity !== 'info')
  if (!fresh.length) return
  const { toast } = useStore.getState()
  for (const a of fresh.slice(0, 3)) toast({ tone: a.severity === 'critical' ? 'error' : 'warning', title: a.title, message: a.suggested_action })
  if (fresh.length > 3) toast({ tone: 'warning', title: `${fresh.length - 3} more new alerts` })
  alertSound(fresh.some((a) => a.severity === 'critical') ? 'critical' : 'warning')
}

export const useStore = create<State>((set, get) => ({
  snap: null,
  connected: false,
  everConnected: false,
  lastMessageAt: 0,
  userId: (() => {
    try {
      return localStorage.getItem('demo-user') || 'u-admin'
    } catch {
      return 'u-admin'
    }
  })(),
  toasts: [],
  confirmReq: null,
  selectedDevice: null,
  engineStage: '',
  engineError: null,
  engineRestored: false,
  needLogin: false,
  signedIn: false,
  session: null,
  setSnap: (s) => {
    const farm = currentFarm()
    if (farm && s.farm_ref && s.farm_ref !== farm) return // a late update for the farm we just left
    announceNewAlerts(get().snap, s)
    set({ snap: s, lastMessageAt: Date.now() })
  },
  setConnected: (c) => set((st) => ({ connected: c, everConnected: st.everConnected || c })),
  setUser: (id) => {
    try {
      localStorage.setItem('demo-user', id)
    } catch {
      /* storage unavailable: keep for this visit */
    }
    set({ userId: id })
  },
  toast: (t) => {
    const id = toastId++
    set((st) => ({ toasts: [...st.toasts.slice(-4), { ...t, id }] }))
    setTimeout(() => get().dismiss(id), t.tone === 'error' ? 9000 : 5000)
  },
  dismiss: (id) => set((st) => ({ toasts: st.toasts.filter((t) => t.id !== id) })),
  confirm: (req) =>
    new Promise<boolean>((resolve) => {
      set({ confirmReq: { ...req, resolve } })
    }),
  closeConfirm: (ok) => {
    const req = get().confirmReq
    set({ confirmReq: null })
    req?.resolve(ok)
  },
  openDevice: (id) => set({ selectedDevice: id }),
}))

/** Run an API call and report the outcome as a toast. Control results with ok=false are failures. */
export async function runAction<T>(
  fn: () => Promise<T>,
  opts: { success?: string; failure?: string } = {},
): Promise<T | null> {
  const { toast } = useStore.getState()
  try {
    const res = await fn()
    const r = res as unknown as Partial<ControlResult> & { message?: string }
    if (r && typeof r === 'object' && 'ok' in r && r.ok === false) {
      toast({
        tone: 'error',
        title: r.partial ? 'Only partly completed' : opts.failure || 'The equipment reported a failure',
        message: r.message,
      })
    } else {
      toast({ tone: 'success', title: opts.success || 'Done', message: r?.message })
    }
    return res
  } catch (e) {
    const msg = e instanceof ApiError ? e.message : String(e)
    toast({ tone: 'error', title: opts.failure || 'Action failed', message: msg })
    return null
  }
}

// ---------------------------------------------------------------- live connection
let ws: WebSocket | null = null
let retry = 0
let pingTimer: number | undefined

setLoginHandler(() => useStore.setState({ needLogin: true }))

/** Sign in (account or shared server password), then start live updates. */
export async function signIn(password: string, username?: string): Promise<void> {
  await api.post('/api/login', { password, username: username || null })
  await loadSession()
  useStore.setState({ needLogin: false, signedIn: true })
  startSocket()
}

async function loadSession(): Promise<Session | null> {
  try {
    const s = await api.get<Session>('/api/session')
    useStore.setState({ session: s, signedIn: s.required && s.signed_in })
    // an account only sees its own farms: open one it may use
    if (s.mode === 'accounts' && s.signed_in && s.farms && s.farms.length) {
      const cur = currentFarm() || s.default
      if (!s.farms.includes(cur)) localStorage.setItem('farm', s.farms[0])
    }
    return s
  } catch {
    return null
  }
}

export async function signOut(): Promise<void> {
  await api.post('/api/logout', {}).catch(() => undefined)
  location.reload()
}

export function connectLive() {
  const { setSnap, setConnected } = useStore.getState()
  if (ENGINE) {
    // self-contained build: the whole backend runs in this browser
    startEngine({
      onState: (json) => {
        setSnap(JSON.parse(json) as Snapshot)
        if (!useStore.getState().connected) setConnected(true)
      },
      onProgress: (stage) => useStore.setState({ engineStage: stage }),
      onReady: (restored) => useStore.setState({ engineRestored: restored }),
      onError: (message) => useStore.setState({ engineError: message }),
    })
    return
  }
  // a server reachable by others asks who you are first (accounts, or IRRIGATION_PASSWORD)
  loadSession().then((s) => {
    if (s && s.required && !s.signed_in) useStore.setState({ needLogin: true })
    else startSocket()
  })
}

let socketStarted = false
function startSocket() {
  if (socketStarted) return
  socketStarted = true
  const { setSnap, setConnected } = useStore.getState()
  // initial state over REST so the page renders even before the socket opens
  api.get<Snapshot>('/api/state').then(setSnap).catch(() => undefined)
  const open = () => {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws'
    const farm = currentFarm()
    ws = new WebSocket(`${proto}://${location.host}/api/ws${farm ? `?farm=${encodeURIComponent(farm)}` : ''}`)
    const mine = ws
    ws.onopen = () => {
      retry = 0
      setConnected(true)
      clearInterval(pingTimer)
      pingTimer = window.setInterval(() => ws?.readyState === 1 && ws.send('ping'), 20000)
    }
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data)
        if (msg.type === 'state') setSnap(msg.data)
      } catch {
        /* ignore malformed frames */
      }
    }
    ws.onclose = (ev) => {
      if (ws !== mine) return // replaced after switching farms
      setConnected(false)
      if (ev.code === 4403) {
        // no access to that farm (any more): back to a farm this account may open
        localStorage.removeItem('farm')
        void loadSession().then(() => reopenSocket?.())
        return
      }
      if (ev.code === 4401) {
        socketStarted = false
        useStore.setState({ needLogin: true, snap: null })
        return
      }
      clearInterval(pingTimer)
      retry = Math.min(retry + 1, 6)
      setTimeout(open, 500 * 2 ** retry)
    }
    ws.onerror = () => mine.close()
  }
  reopenSocket = () => {
    const old = ws
    ws = null
    old?.close()
    clearInterval(pingTimer)
    api.get<Snapshot>('/api/state').then(setSnap).catch(() => undefined)
    open()
  }
  open()
}
let reopenSocket: (() => void) | null = null

/** Show another farm of this installation. */
export function switchFarm(id: string) {
  try {
    if (id) localStorage.setItem('farm', id)
    else localStorage.removeItem('farm')
  } catch {
    /* private mode: the choice lasts until reload */
  }
  useStore.setState({ snap: null })
  if (ENGINE) engineSetFarm(id)
  else reopenSocket?.()
}

export function useSnap(): Snapshot {
  const snap = useStore((s) => s.snap)
  if (!snap) throw new Error('snapshot not loaded')
  return snap
}

export function useCurrentUser() {
  const snap = useStore((s) => s.snap)
  const userId = useStore((s) => s.userId)
  const session = useStore((s) => s.session)
  const acc = session?.mode === 'accounts' ? session.account : null
  if (acc && snap) {
    const role = acc.is_admin ? 'admin' : acc.access[snap.farm_ref] ?? acc.access['*'] ?? 'viewer'
    return { id: acc.id, name: acc.name || acc.username, role, title: acc.is_admin ? 'Installation administrator' : '' } as const
  }
  return snap?.users.find((u) => u.id === userId) ?? snap?.users[0]
}

export { loadSession }

const RANK = { viewer: 0, technician: 1, manager: 2, admin: 3 }
export function useCan(role: keyof typeof RANK): boolean {
  const u = useCurrentUser()
  return u ? RANK[u.role] >= RANK[role] : false
}
