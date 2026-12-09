// Talks to the in-browser engine (src/engine/worker.ts) in the self-contained build.
// The rest of the app uses it through lib/api.ts and lib/store.ts exactly like the server.

export const ENGINE = import.meta.env.VITE_ENGINE === '1'

/** The farm on screen ('' = the default farm). */
export function currentFarm(): string {
  try {
    return localStorage.getItem('farm') || ''
  } catch {
    return ''
  }
}

type Out =
  | { t: 'progress'; stage: string }
  | { t: 'ready'; restored: boolean }
  | { t: 'state'; json: string }
  | { t: 'reply'; id: number; status: number; body: string }
  | { t: 'error'; message: string }
  | { t: 'warn'; message: string }
  | { t: 'saved' }
  | { t: 'reset-done' }

interface Handlers {
  onState: (json: string) => void
  onProgress: (stage: string) => void
  onReady: (restored: boolean) => void
  onError: (message: string) => void
}

let worker: Worker | null = null
let nextId = 1
const pending = new Map<number, (r: { status: number; body: string }) => void>()
const waiters = new Map<string, () => void>()

export function startEngine(h: Handlers) {
  if (worker) return
  worker = new Worker(new URL('../engine/worker.ts', import.meta.url), { type: 'module' })
  worker.postMessage({ t: 'farm', farm: currentFarm() })
  worker.onmessage = (ev: MessageEvent<Out>) => {
    const m = ev.data
    switch (m.t) {
      case 'state':
        h.onState(m.json)
        break
      case 'reply':
        pending.get(m.id)?.(m)
        pending.delete(m.id)
        break
      case 'progress':
        h.onProgress(m.stage)
        break
      case 'ready':
        h.onReady(m.restored)
        break
      case 'error':
        h.onError(m.message)
        break
      case 'warn':
        console.warn('engine:', m.message)
        break
      case 'saved':
      case 'reset-done':
        waiters.get(m.t)?.()
        waiters.delete(m.t)
        break
    }
  }
  worker.onerror = (e) => h.onError(e.message || 'The engine could not start in this browser.')
  // keep the visitor's farm when they leave or switch tabs
  const flush = () => worker?.postMessage({ t: 'save' })
  document.addEventListener('visibilitychange', () => document.visibilityState === 'hidden' && flush())
  window.addEventListener('pagehide', flush)
}

export function engineCall(method: string, url: string, body: unknown, user: string, farm = ''): Promise<{ status: number; body: string }> {
  if (!worker) return Promise.reject(new Error('The engine is not running.'))
  const id = nextId++
  return new Promise((resolve) => {
    pending.set(id, resolve)
    worker!.postMessage({ t: 'call', id, method, url, body: body === undefined ? '' : JSON.stringify(body), user, farm })
  })
}

/** Show another farm (its state is sent right away). */
export function engineSetFarm(farm: string) {
  worker?.postMessage({ t: 'farm', farm })
}

function waitFor(kind: 'saved' | 'reset-done', msg: object): Promise<void> {
  return new Promise((resolve) => {
    waiters.set(kind, resolve)
    worker?.postMessage(msg)
    setTimeout(resolve, 5000)
  })
}

/** Forget this browser's farm and start again from the demo farm. */
export async function resetEngineFarm() {
  await waitFor('reset-done', { t: 'reset' })
  location.reload()
}

export const saveEngineFarm = () => waitFor('saved', { t: 'save' })
