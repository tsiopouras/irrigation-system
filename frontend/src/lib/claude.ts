// Artifact platform capabilities (only present when the page is shown as a claude.ai artifact).
interface Downloads {
  save(file: { filename: string; data: Blob | string }): Promise<unknown>
}
declare global {
  interface Window {
    claude?: { use(name: string): Promise<unknown> }
  }
}

export async function downloadsCapability(): Promise<Downloads | null> {
  try {
    return ((await window.claude?.use('downloads')) as Downloads | null) ?? null
  } catch {
    return null
  }
}
