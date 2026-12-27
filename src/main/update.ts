import { readFileSync, writeFileSync } from 'node:fs'
import type { UpdateCheck, UpdateSetup } from '../shared/types.ts'

const REPO = 'mrtndimitrov/mail-plus-plus'
const LATEST = `https://api.github.com/repos/${REPO}/releases/latest`
export const DOWNLOAD_PAGE = `https://github.com/${REPO}/releases/latest`
const DAY = 24 * 60 * 60_000

/** '1.2.3' from a release's tag ('v1.2.3'), or null if it isn't one. */
function versionOf(tag: unknown): string | null {
  const parts = /^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/.exec(String(tag ?? '').trim())
  return parts && parts.slice(1).map(Number).join('.')
}

export function isNewer(a: string | null, b: string | null): boolean {
  const [x, y] = [a, b].map((v) => versionOf(v)?.split('.').map(Number))
  if (!x || !y) return false
  const at = x.findIndex((n, i) => n !== y[i])
  return at >= 0 && x[at]! > y[at]!
}

interface Kept {
  /** Look without being asked. */
  auto: boolean
  /** When GitHub last answered, and with which version. */
  checked: number
  latest: string | null
  /** The version the person doesn't want to hear about. */
  skipped: string | null
}

/**
 * Asks GitHub for the latest release, at most once a day, and only says so: nothing is downloaded or
 * installed. The request carries nothing about the person, their mail or the version they have.
 */
export class Updates {
  private current: string
  private file: string
  private fetch: typeof globalThis.fetch
  private now: () => number
  private kept: Kept

  constructor(current: string, file: string, fetch: typeof globalThis.fetch = globalThis.fetch, now: () => number = Date.now) {
    this.current = current
    this.file = file
    this.fetch = fetch
    this.now = now
    let kept: Partial<Kept> | null = null
    try {
      kept = JSON.parse(readFileSync(file, 'utf8'))
    } catch {
      // The first time.
    }
    this.kept = {
      auto: kept?.auto !== false,
      checked: Number.isFinite(kept?.checked) ? kept!.checked! : 0,
      latest: versionOf(kept?.latest),
      skipped: versionOf(kept?.skipped)
    }
  }

  setup(): UpdateSetup {
    return { current: this.current, auto: this.kept.auto }
  }

  setAuto(auto: boolean): void {
    this.change({ auto })
  }

  skip(version: string): void {
    this.change({ skipped: versionOf(version) })
  }

  /** Asks now. Throws when it can't tell. */
  async check(): Promise<UpdateCheck> {
    let latest: string | null = null
    try {
      const response = await this.fetch(LATEST, {
        headers: { 'User-Agent': 'mail-plus-plus', Accept: 'application/vnd.github+json' },
        signal: AbortSignal.timeout(15_000)
      })
      if (response.ok) latest = versionOf((await response.json())?.tag_name)
    } catch {
      throw new Error("Can't reach GitHub to check for a new version. Check your internet connection.")
    }
    if (!latest) throw new Error("GitHub couldn't tell which version is the newest. Try again later.")
    this.change({ checked: this.now(), latest })
    return { latest, newer: isNewer(latest, this.current) }
  }

  /** The newer version to tell the person about, or null. Asks nobody. */
  notice(): string | null {
    const { auto, latest, skipped } = this.kept
    return auto && latest !== skipped && isNewer(latest, this.current) ? latest : null
  }

  /** Asks if that was a day ago or more, and stays quiet if it can't. */
  async look(): Promise<void> {
    const age = this.now() - this.kept.checked
    if (this.kept.auto && (age >= DAY || age < 0)) await this.check().catch(() => {})
  }

  private change(change: Partial<Kept>): void {
    this.kept = { ...this.kept, ...change }
    try {
      writeFileSync(this.file, JSON.stringify(this.kept))
    } catch (error) {
      console.error('Could not save the update settings:', error)
    }
  }
}
