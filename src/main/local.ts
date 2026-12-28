import type { MailConnection } from './connection.ts'
import { toMessage } from './pop3.ts'
import type { MessageLocation, Store } from './store.ts'

/** What can be done with the mail in a folder, wherever that is kept. */
export type FolderAccess = Omit<MailConnection, 'signIn' | 'listFolders' | 'findOwnerName' | 'append' | 'close'>

/** Folders that exist only on this computer. The database has the only copy, so there is nothing to keep in step. */
export class LocalFolders implements FolderAccess {
  private store: Store

  constructor(store: Store) {
    this.store = store
  }

  /** Puts a message in a folder, as read. */
  async add(folderId: number, source: Buffer): Promise<void> {
    this.store.addLocal(folderId, { ...await toMessage(0, undefined, source), seen: true }, source)
  }

  async fetchSource(at: MessageLocation): Promise<Buffer> {
    const source = this.store.localSource(at.id)
    if (!source) throw new Error('This message was deleted.')
    return source
  }

  async move(): Promise<void> {
    throw new Error("Mail that is kept only on this computer can't be moved to a folder on the mail server.")
  }

  async syncFolder(): Promise<boolean> { return false }
  async loadOlder(): Promise<boolean> { return false }
  // The database is changed by the caller, which is all there is to do.
  async setFlag(): Promise<void> {}
  async setKeyword(): Promise<boolean> { return true }
  async delete(): Promise<void> {}
  async markAllSeen(): Promise<void> {}
}
