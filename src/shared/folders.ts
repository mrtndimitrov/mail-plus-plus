import type { Folder, MoveTarget } from './types.ts'

export const SPECIAL_NAMES: Record<string, string> = {
  '\\Inbox': 'Inbox', '\\Drafts': 'Drafts', '\\Sent': 'Sent',
  '\\Archive': 'Archive', '\\Junk': 'Junk', '\\Trash': 'Trash'
}

/** Gmail lists these marks as folders, but mail can't be filed under them. */
export const MARKS = ['\\Flagged', '\\Important']

/** Where rules may move new mail of an account. POP3 accounts have no such folders. */
export const ruleFolders = (accountId: number, folders: Folder[]): Folder[] =>
  folders.filter((f) => f.accountId === accountId && f.selectable && !f.local && !['\\Inbox', '\\Drafts', ...MARKS].includes(f.specialUse ?? ''))

export const toTarget = (f: Folder): MoveTarget => ({ special: f.specialUse, path: f.path, name: f.name })

export const targetName = ({ special, name }: MoveTarget) => SPECIAL_NAMES[special ?? ''] ?? name

/** The folder a rule means in this account. The same folder may have another path in each account, but not two candidates. */
export function ruleFolder({ special, path, name }: MoveTarget, accountId: number, folders: Folder[]): Folder | undefined {
  const own = ruleFolders(accountId, folders)
  if (special) return own.find((f) => f.specialUse === special)
  const named = own.filter((f) => f.name.toLowerCase() === name.toLowerCase())
  return own.find((f) => f.path === path) ?? (named.length === 1 ? named[0] : undefined)
}
