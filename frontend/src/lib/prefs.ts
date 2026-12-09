// Per-browser display preferences: theme and language. Saved in localStorage when available.
import { create } from 'zustand'

export type ThemePref = 'system' | 'light' | 'dark'
export type Lang = 'el' | 'en'

function load(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}
function save(key: string, value: string) {
  try {
    localStorage.setItem(key, value)
  } catch {
    /* storage unavailable: keep the choice for this visit only */
  }
}

function initialLang(): Lang {
  const saved = load('lang')
  if (saved === 'el' || saved === 'en') return saved
  return 'el' // Greek by default; English is one click away
}

interface Prefs {
  theme: ThemePref
  lang: Lang
  dark: boolean
  sound: boolean
  setSound: (on: boolean) => void
  setTheme: (t: ThemePref) => void
  setLang: (l: Lang) => void
}

/** System theme: a host page's data-theme attribute wins over the OS setting. */
function systemDark(): boolean {
  const attr = document.documentElement.getAttribute('data-theme')
  if (attr === 'dark') return true
  if (attr === 'light') return false
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false
}

function resolve(theme: ThemePref): boolean {
  return theme === 'dark' || (theme === 'system' && systemDark())
}

const savedTheme = load('theme')
const theme0: ThemePref = savedTheme === 'light' || savedTheme === 'dark' ? savedTheme : 'system'

export const usePrefs = create<Prefs>((set) => ({
  theme: theme0,
  lang: initialLang(),
  dark: resolve(theme0),
  sound: load('sound') !== 'off',
  setSound: (on) => {
    save('sound', on ? 'on' : 'off')
    set({ sound: on })
  },
  setTheme: (theme) => {
    save('theme', theme)
    set({ theme, dark: resolve(theme) })
  },
  setLang: (lang) => {
    save('lang', lang)
    set({ lang })
  },
}))

function apply() {
  const { dark, lang } = usePrefs.getState()
  const root = document.documentElement
  root.classList.toggle('dark', dark)
  root.lang = lang
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#0e1210' : '#1b5631')
}

/** Keep <html> in step with the preferences and with system/host theme changes. */
export function initPrefs() {
  apply()
  usePrefs.subscribe(apply)
  const recheck = () => {
    const { theme, dark } = usePrefs.getState()
    const next = resolve(theme)
    if (next !== dark) usePrefs.setState({ dark: next })
  }
  window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', recheck)
  const watcher = new MutationObserver(recheck)
  watcher.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
}
