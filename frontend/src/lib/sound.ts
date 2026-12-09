// A short, gentle chime for new critical alerts. Browsers allow sound only after the person has
// interacted with the page, so the audio context is unlocked on the first tap or click.
import { usePrefs } from './prefs'

let ctx: AudioContext | null = null

function unlock() {
  try {
    ctx ??= new AudioContext()
    if (ctx.state === 'suspended') void ctx.resume()
  } catch {
    ctx = null
  }
}
if (typeof window !== 'undefined') {
  window.addEventListener('pointerdown', unlock, { once: false, passive: true })
  window.addEventListener('keydown', unlock, { once: false })
}

export function alertSound(severity: 'critical' | 'warning') {
  if (!usePrefs.getState().sound || !ctx || ctx.state !== 'running') return
  const now = ctx.currentTime
  const tones = severity === 'critical' ? [880, 660, 880] : [660]
  tones.forEach((f, i) => {
    const o = ctx!.createOscillator()
    const g = ctx!.createGain()
    o.type = 'sine'
    o.frequency.value = f
    const t0 = now + i * 0.18
    g.gain.setValueAtTime(0.0001, t0)
    g.gain.exponentialRampToValueAtTime(0.15, t0 + 0.02)
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.16)
    o.connect(g).connect(ctx!.destination)
    o.start(t0)
    o.stop(t0 + 0.17)
  })
}
