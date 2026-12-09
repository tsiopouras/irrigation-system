// Thin REST client. Errors are thrown as ApiError with the backend's plain-language detail.
import { currentFarm, ENGINE, engineCall } from './engine'

export class ApiError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

let onLoginRequired: (() => void) | null = null
/** Called when the server says the sign-in has expired. */
export function setLoginHandler(fn: () => void) {
  onLoginRequired = fn
}

function currentUser(): string {
  try {
    return localStorage.getItem('demo-user') || 'u-admin'
  } catch {
    return 'u-admin'
  }
}

function parse(text: string): unknown {
  try {
    return text ? JSON.parse(text) : null
  } catch {
    return text
  }
}

function detailOf(data: unknown, status: number): string {
  if (data && typeof data === 'object' && 'detail' in data) {
    const d = (data as { detail: unknown }).detail
    if (typeof d === 'string') return d
    if (Array.isArray(d)) return d.map((x: { msg?: string; loc?: string[] }) => `${x.loc?.slice(-1)[0] ?? ''}: ${x.msg ?? ''}`).join('; ')
  }
  return `Request failed (${status})`
}

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  if (ENGINE) {
    // self-contained build: the backend runs in this browser (lib/engine.ts)
    let out: { status: number; body: string }
    try {
      out = await engineCall(method, url, body, currentUser(), currentFarm())
    } catch (e) {
      throw new ApiError(0, e instanceof Error ? e.message : String(e))
    }
    const data = parse(out.body)
    if (out.status >= 400) throw new ApiError(out.status, detailOf(data, out.status))
    return data as T
  }
  let res: Response
  try {
    res = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-User-Id': currentUser(), ...(currentFarm() ? { 'X-Farm-Id': currentFarm() } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  } catch {
    throw new ApiError(0, 'Cannot reach the server. Check that the backend is running.')
  }
  const data = parse(await res.text())
  if (res.status === 404 && currentFarm() && detailOf(data, 404) === 'Farm not found') {
    // the farm chosen in this browser was deleted: go back to the default farm
    localStorage.removeItem('farm')
    location.reload()
  }
  if (res.status === 401 && data && typeof data === 'object' && (data as { code?: string }).code === 'login_required') onLoginRequired?.()
  if (!res.ok) throw new ApiError(res.status, detailOf(data, res.status))
  return data as T
}

export const api = {
  get: <T>(url: string) => request<T>('GET', url),
  post: <T>(url: string, body: unknown = {}) => request<T>('POST', url, body),
  put: <T>(url: string, body: unknown) => request<T>('PUT', url, body),
  del: <T>(url: string) => request<T>('DELETE', url),
}
