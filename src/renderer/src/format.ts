import { SPECIAL_NAMES } from '../../shared/folders.ts'
import type { Address, Folder } from '../../shared/types.ts'

const time = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' })
const day = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' })
const date = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' })
const full = new Intl.DateTimeFormat(undefined, { dateStyle: 'full', timeStyle: 'short' })

export function shortDate(ms: number): string {
  const then = new Date(ms)
  const now = new Date()
  if (then.toDateString() === now.toDateString()) return time.format(then)
  return (then.getFullYear() === now.getFullYear() ? day : date).format(then)
}

export const fullDate = (ms: number) => full.format(new Date(ms))

export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 ** 2) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / 1024 ** 2).toFixed(1)} MB`
}

export const displayName = (a: Address) => a.name || a.address || 'Unknown sender'

export const fullAddress = (a: Address) => (a.name && a.address ? `${a.name} <${a.address}>` : a.name || a.address)

export const isSpecial = (f: Folder) => !!f.specialUse && f.specialUse in SPECIAL_NAMES
export const folderName = (f: Folder) => (isSpecial(f) ? SPECIAL_NAMES[f.specialUse!]! : f.name) + (f.local ? ' (this computer)' : '')

/** Containers such as "[Gmail]" only matter when they still have ordinary folders inside. */
export function isVisible(folder: Folder, all: Folder[]): boolean {
  return folder.selectable || all.some((f) =>
    f.accountId === folder.accountId && f.depth > folder.depth && f.path.startsWith(folder.path) && f.selectable && !isSpecial(f))
}

export const isDraft = (message: { folderId: number }, folders: Folder[]): boolean =>
  folders.find((f) => f.id === message.folderId)?.specialUse === '\\Drafts'
