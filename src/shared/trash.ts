import type { Folder } from './types.ts'

/** Where mail deleted from this folder goes. Undefined when deleting it there is permanent. */
export function trashFor(folders: Folder[], folderId: number): Folder | undefined {
  const accountId = folders.find((f) => f.id === folderId)?.accountId
  const trash = folders.find((f) => f.accountId === accountId && f.specialUse === '\\Trash' && f.selectable)
  return trash?.id === folderId ? undefined : trash
}
