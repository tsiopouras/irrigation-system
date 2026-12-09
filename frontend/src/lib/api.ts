// Thin REST client. Errors are thrown as ApiError with the backend's plain-language detail.
import { PREVIEW, PREVIEW_REFUSAL, previewGet } from './preview'

export class ApiError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

function currentUser(): string {
  try {
    return localStorage.getItem('demo-user') || 'u-admin'
  } catch {
    return 'u-admin'
  }
}

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  if (PREVIEW) {
    if (method !== 'GET') throw new ApiError(0, PREVIEW_REFUSAL)
    try {
      return await previewGet<T>(url)
    } catch (e) {
      throw new ApiError(404, e instanceof Error ? e.message : String(e))
    }
  }
  let res: Response
  try {
    res = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-User-Id': currentUser() },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  } catch {
    throw new ApiError(0, 'Cannot reach the server. Check that the backend is running.')
  }
  const text = await res.text()
  let data: unknown = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = text
  }
  if (!res.ok) {
    let detail = `Request failed (${res.status})`
    if (data && typeof data === 'object' && 'detail' in data) {
      const d = (data as { detail: unknown }).detail
      if (typeof d === 'string') detail = d
      else if (Array.isArray(d)) detail = d.map((x: { msg?: string; loc?: string[] }) => `${x.loc?.slice(-1)[0] ?? ''}: ${x.msg ?? ''}`).join('; ')
    }
    throw new ApiError(res.status, detail)
  }
  return data as T
}

export const api = {
  get: <T>(url: string) => request<T>('GET', url),
  post: <T>(url: string, body: unknown = {}) => request<T>('POST', url, body),
  put: <T>(url: string, body: unknown) => request<T>('PUT', url, body),
  del: <T>(url: string) => request<T>('DELETE', url),
}
