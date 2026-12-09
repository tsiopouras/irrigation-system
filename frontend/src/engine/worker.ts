/// <reference lib="webworker" />
// Runs the real Python backend (FastAPI app, services, simulation) in the browser with Pyodide.
// Python and its packages load from the official Pyodide CDN; the backend source code comes from the
// page's own py/app.json. A new visitor's farm is generated on the spot (a few days of simulated
// history) and then kept in IndexedDB.

declare const self: DedicatedWorkerGlobalScope

type In =
  | { t: 'call'; id: number; method: string; url: string; body: string; user: string; farm: string }
  | { t: 'farm'; farm: string }
  | { t: 'save' }
  | { t: 'reset' }

interface PyRuntime {
  weather_due(farm: string): string
  weather_loaded(farm: string, text: string, error: string): void
  request(method: string, url: string, body: string, user: string, farm: string): Promise<string>
  tick(seconds: number, farm: string): string
  snapshot(farm: string): string
  save(): void
  files(): string
}
interface Pyodide {
  loadPackage(names: string[]): Promise<unknown>
  runPythonAsync(code: string): Promise<unknown>
  globals: { get(name: string): unknown }
  FS: { mkdirTree(p: string): void; writeFile(p: string, d: Uint8Array): void; readFile(p: string): Uint8Array; analyzePath(p: string): { exists: boolean } }
}

const BASE = new URL('../py/', import.meta.url).href
// Official Pyodide distribution (Python 3.14). Its packages (fastapi, pydantic, tzdata) load from the same place.
const PYODIDE = 'https://cdn.jsdelivr.net/pyodide/v314.0.8/full/'
const DB_PATH = '/data/irrigation.db'
const IDB_NAME = 'smart-irrigation'
const IDB_KEY = 'farm-db' // the first farm (key kept from single-farm builds)
const IDB_INDEX = 'farms-index'
const IDB_IDS = 'farm-ids'
const keyFor = (id: string) => (id === 'main' ? IDB_KEY : `farm-db:${id}`)
// Bump when a new build cannot open databases saved by an older one.
const DB_FORMAT = 1

const post = (m: unknown, transfer: Transferable[] = []) => self.postMessage(m, transfer)
const progress = (stage: string) => post({ t: 'progress', stage })

// ------------------------------------------------------------------ IndexedDB (the visitor's saved farm)
function idb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(IDB_NAME, 1)
    r.onupgradeneeded = () => r.result.createObjectStore('kv')
    r.onsuccess = () => resolve(r.result)
    r.onerror = () => reject(r.error)
  })
}
async function idbGet<T>(key: string): Promise<T | undefined> {
  try {
    const db = await idb()
    return await new Promise((resolve) => {
      const r = db.transaction('kv').objectStore('kv').get(key)
      r.onsuccess = () => resolve(r.result as T)
      r.onerror = () => resolve(undefined)
    })
  } catch {
    return undefined
  }
}
async function idbSet(key: string, value: unknown): Promise<boolean> {
  try {
    const db = await idb()
    return await new Promise((resolve) => {
      const tx = db.transaction('kv', 'readwrite')
      tx.objectStore('kv').put(value, key)
      tx.oncomplete = () => resolve(true)
      tx.onerror = () => resolve(false)
    })
  } catch {
    return false
  }
}
async function idbDelete(key: string) {
  try {
    const db = await idb()
    await new Promise((resolve) => {
      const tx = db.transaction('kv', 'readwrite')
      tx.objectStore('kv').delete(key)
      tx.oncomplete = tx.onerror = () => resolve(null)
    })
  } catch {
    /* nothing saved */
  }
}

// ------------------------------------------------------------------ files
async function sourceFiles(): Promise<Record<string, string>> {
  const r = await fetch(BASE + 'app.json')
  if (!r.ok) throw new Error(`app.json: HTTP ${r.status}`)
  return (await r.json()) as Record<string, string>
}
// Days of simulated history generated for a new visitor (more days take longer to start).
const HISTORY_DAYS = 3

// ------------------------------------------------------------------ engine
let py: Pyodide
let rt: PyRuntime
let queue: Promise<unknown> = Promise.resolve()
let frozen = false // set while starting over: nothing may be saved any more
let activeFarm = '' // the farm on screen ('' = default)
/** One Python call at a time: requests and ticks never interleave. */
function serial<T>(fn: () => Promise<T> | T): Promise<T> {
  const p = queue.then(fn, fn)
  queue = p.catch(() => undefined)
  return p
}

let saveTimer: ReturnType<typeof setTimeout> | undefined
/** Save soon after a change, so a reload right after an action keeps it. */
function saveSoon() {
  clearTimeout(saveTimer)
  saveTimer = setTimeout(() => void save(), 1000)
}

async function save() {
  if (!rt || frozen) return
  const list = JSON.parse(await serial(() => { rt.save(); return rt.files() })) as { index: string; farms: { id: string; path: string }[] }
  for (const f of list.farms) {
    if (!py.FS.analyzePath(f.path).exists) continue
    await idbSet(keyFor(f.id), { format: DB_FORMAT, saved: Date.now(), data: py.FS.readFile(f.path) })
  }
  await idbSet(IDB_INDEX, new TextDecoder().decode(py.FS.readFile(list.index)))
  // forget farms that were deleted
  const before = (await idbGet<string[]>(IDB_IDS)) ?? []
  const now = list.farms.map((f) => f.id)
  for (const id of before.filter((x) => !now.includes(x))) await idbDelete(keyFor(id))
  await idbSet(IDB_IDS, now)
}

async function start() {
  progress('Downloading the farm engine…')
  // Some hosts (for example the claude.ai artifact viewer) allow the loader script but block the
  // downloads it makes, and Pyodide then waits forever. Check first and fail with a clear reason.
  try {
    await fetch(PYODIDE + 'pyodide-lock.json', { method: 'HEAD' })
  } catch {
    throw new Error('BLOCKED')
  }
  const { loadPyodide } = (await import(/* @vite-ignore */ PYODIDE + 'pyodide.mjs')) as { loadPyodide: (o: { indexURL: string }) => Promise<Pyodide> }
  const [pyodide, files] = await Promise.all([loadPyodide({ indexURL: PYODIDE }), sourceFiles()])
  py = pyodide
  progress('Installing packages…')
  await py.loadPackage(['fastapi', 'pydantic', 'tzdata'])
  for (const [path, text] of Object.entries(files)) {
    const full = '/home/pyodide/backend/' + path
    py.FS.mkdirTree(full.slice(0, full.lastIndexOf('/')))
    py.FS.writeFile(full, new TextEncoder().encode(text))
  }

  progress('Loading your farm…')
  py.FS.mkdirTree('/data')
  const saved = await idbGet<{ format: number; data: Uint8Array }>(IDB_KEY)
  const restored = !!saved && saved.format === DB_FORMAT
  if (restored) {
    py.FS.writeFile(DB_PATH, saved!.data)
    // further farms: the list file and one database each
    const index = await idbGet<string>(IDB_INDEX)
    if (index) {
      py.FS.writeFile('/data/farms.json', new TextEncoder().encode(index))
      for (const f of (JSON.parse(index) as { farms: { id: string; file: string }[] }).farms) {
        if (f.id === 'main') continue
        const rec = await idbGet<{ format: number; data: Uint8Array }>(keyFor(f.id))
        if (!rec || rec.format !== DB_FORMAT) continue
        const path = f.file.startsWith('/') ? f.file : '/data/' + f.file
        py.FS.mkdirTree(path.slice(0, path.lastIndexOf('/')))
        py.FS.writeFile(path, rec.data)
      }
    }
  }

  progress(restored ? 'Starting the simulation…' : 'Generating the demo farm and its first days of history…')
  await py.runPythonAsync(`
import sys
sys.path.insert(0, '/home/pyodide/backend')
from app.browser import BrowserRuntime
rt = BrowserRuntime('${DB_PATH}', backfill_days=${restored ? 'None' : HISTORY_DAYS})
`)
  rt = py.globals.get('rt') as PyRuntime
  post({ t: 'ready', restored })
  post({ t: 'state', json: rt.snapshot(activeFarm) })

  let last = performance.now()
  setInterval(() => {
    void serial(() => {
      const now = performance.now()
      const json = rt.tick((now - last) / 1000, activeFarm)
      last = now
      post({ t: 'state', json })
    }).catch((e) => post({ t: 'warn', message: String(e) }))
  }, 1000)
  setInterval(() => void save(), 15000)
  // real weather for farms on the map: Python says when a refresh is due and where from
  const weather = async () => {
    const farm = activeFarm
    const url = await serial(() => rt.weather_due(farm))
    if (!url) return
    let text = ''
    let error = ''
    try {
      const r = await fetch(url)
      if (r.ok) text = await r.text()
      else error = `HTTP ${r.status}`
    } catch (e) {
      error = `Forecast not reachable: ${e instanceof Error ? e.message : String(e)}`
    }
    await serial(() => rt.weather_loaded(farm, text, error))
  }
  setInterval(() => void weather().catch(() => undefined), 20000)
  void weather().catch(() => undefined)
}

self.onmessage = async (ev: MessageEvent<In>) => {
  const m = ev.data
  if (m.t === 'call') {
    try {
      const out = JSON.parse(await serial(() => rt.request(m.method, m.url, m.body, m.user, m.farm))) as { status: number; body: string }
      post({ t: 'reply', id: m.id, status: out.status, body: out.body })
      if (m.method !== 'GET') {
        post({ t: 'state', json: await serial(() => rt.snapshot(activeFarm)) })
        saveSoon()
      }
    } catch (e) {
      post({ t: 'reply', id: m.id, status: 500, body: JSON.stringify({ detail: String(e) }) })
    }
  } else if (m.t === 'farm') {
    activeFarm = m.farm
    if (rt) post({ t: 'state', json: await serial(() => rt.snapshot(activeFarm)) })
  } else if (m.t === 'save') {
    await save()
    post({ t: 'saved' })
  } else if (m.t === 'reset') {
    frozen = true
    for (const id of (await idbGet<string[]>(IDB_IDS)) ?? []) await idbDelete(keyFor(id))
    await idbDelete(IDB_KEY)
    await idbDelete(IDB_INDEX)
    await idbDelete(IDB_IDS)
    post({ t: 'reset-done' })
  }
}

start().catch((e) => post({ t: 'error', message: e instanceof Error ? e.message : String(e) }))
