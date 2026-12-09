import { create } from 'zustand'
import { api, ApiError } from './api'
import { PREVIEW } from './preview'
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

interface State {
  snap: Snapshot | null
  connected: boolean
  everConnected: boolean
  lastMessageAt: number
  userId: string
  toasts: Toast[]
  confirmReq: ConfirmRequest | null
  selectedDevice: string | null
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
  setSnap: (s) => set({ snap: s, lastMessageAt: Date.now() }),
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
    if (PREVIEW) toast({ tone: 'info', title: 'Preview', message: msg })
    else toast({ tone: 'error', title: opts.failure || 'Action failed', message: msg })
    return null
  }
}

// ---------------------------------------------------------------- live connection
let ws: WebSocket | null = null
let retry = 0
let pingTimer: number | undefined

export function connectLive() {
  const { setSnap, setConnected } = useStore.getState()
  if (PREVIEW) {
    // static preview: one captured snapshot, no live socket
    api.get<Snapshot>('/api/state').then((s) => {
      setSnap({ ...s, sim: { ...s.sim, running: false } }) // the captured clock does not move
      setConnected(true)
    })
    return
  }
  // initial state over REST so the page renders even before the socket opens
  api.get<Snapshot>('/api/state').then(setSnap).catch(() => undefined)
  const open = () => {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws'
    ws = new WebSocket(`${proto}://${location.host}/api/ws`)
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
    ws.onclose = () => {
      setConnected(false)
      clearInterval(pingTimer)
      retry = Math.min(retry + 1, 6)
      setTimeout(open, 500 * 2 ** retry)
    }
    ws.onerror = () => ws?.close()
  }
  open()
}

export function useSnap(): Snapshot {
  const snap = useStore((s) => s.snap)
  if (!snap) throw new Error('snapshot not loaded')
  return snap
}

export function useCurrentUser() {
  const snap = useStore((s) => s.snap)
  const userId = useStore((s) => s.userId)
  return snap?.users.find((u) => u.id === userId) ?? snap?.users[0]
}

const RANK = { viewer: 0, technician: 1, manager: 2, admin: 3 }
export function useCan(role: keyof typeof RANK): boolean {
  const u = useCurrentUser()
  return u ? RANK[u.role] >= RANK[role] : false
}
