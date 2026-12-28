import { ImapFlow, type FetchMessageObject, type MessageAddressObject, type MessageStructureObject } from 'imapflow'
import type { Address, ServerSettings } from '../shared/types.ts'
import { FIRST_MESSAGES } from '../shared/types.ts'
import { messageIds, PAGE, type Credentials, type MailConnection } from './connection.ts'
import type { Flag, FolderInput, Marks, MessageInput, MessageLocation, Store } from './store.ts'

const SPECIAL_ORDER = ['\\Inbox', '\\Drafts', '\\Sent', '\\Archive', '\\Junk', '\\Trash']

const HEADERS = { uid: true, flags: true, envelope: true, internalDate: true, bodyStructure: true, headers: ['references'] }

/** Servers limit how long a command may be, so long lists of messages are sent in batches. */
function* batches(uids: number[]): Generator<string> {
  for (let i = 0; i < uids.length; i += 500) yield uids.slice(i, i + 500).join(',')
}

const toAddress = (a?: MessageAddressObject): Address => ({ name: a?.name ?? '', address: a?.address ?? '' })

function hasAttachment(node?: MessageStructureObject): boolean {
  return !!node && (node.disposition?.toLowerCase() === 'attachment' || !!node.childNodes?.some(hasAttachment))
}

const toMarks = (flags?: Set<string>): Marks => ({
  seen: !!flags?.has('\\Seen'),
  flagged: !!flags?.has('\\Flagged'),
  keywords: [...(flags ?? [])].filter((f) => !f.startsWith('\\')).map((f) => f.toLowerCase())
})

function toMessage(m: FetchMessageObject): MessageInput {
  const time = new Date(m.envelope?.date ?? m.internalDate ?? 0).getTime()
  return {
    uid: m.uid,
    messageId: m.envelope?.messageId ?? null,
    references: messageIds(m.headers?.toString(), m.envelope?.inReplyTo),
    subject: m.envelope?.subject ?? '',
    from: toAddress(m.envelope?.from?.[0]),
    to: (m.envelope?.to ?? []).map(toAddress),
    cc: (m.envelope?.cc ?? []).map(toAddress),
    date: Number.isNaN(time) ? new Date(m.internalDate ?? 0).getTime() || 0 : time,
    ...toMarks(m.flags),
    hasAttachments: hasAttachment(m.bodyStructure)
  }
}

const setMark = (client: ImapFlow, uids: string, name: string, on: boolean): Promise<boolean> =>
  on ? client.messageFlagsAdd(uids, [name], { uid: true }) : client.messageFlagsRemove(uids, [name], { uid: true })

/** One account's IMAP connection. Connects on demand and reconnects after a drop. */
export class ImapConnection implements MailConnection {
  private client: Promise<ImapFlow> | null = null
  private closed = false
  private server: ServerSettings
  private credentials: Credentials
  private rejected = false
  private onInboxChange: () => void
  private returning: ReturnType<typeof setTimeout> | undefined

  constructor(server: ServerSettings, credentials: Credentials, onInboxChange: () => void = () => {}) {
    this.server = server
    this.credentials = credentials
    this.onInboxChange = onInboxChange
  }

  private connect(): Promise<ImapFlow> {
    if (this.closed) return Promise.reject(new Error('This account was removed or changed.'))
    if (this.client) return this.client
    const ready: Promise<ImapFlow> = this.open(() => {
      if (this.client === ready) this.client = null
    })
    this.client = ready
    return ready
  }

  private async open(forget: () => void): Promise<ImapFlow> {
    let auth: Awaited<ReturnType<Credentials>>
    try {
      auth = await this.credentials(this.rejected)
    } catch (error) {
      forget()
      throw error
    }
    const { host, port, security, username } = this.server
    const client = new ImapFlow({
      host, port,
      secure: security === 'tls',
      // true refuses to continue unencrypted, so a stripped STARTTLS can't expose the password.
      doSTARTTLS: security === 'starttls',
      auth: { user: username, ...auth },
      connectionTimeout: 15_000,
      greetingTimeout: 10_000,
      // Listen for new mail soon after the last command instead of the default 15 seconds.
      autoIdleDelay: 1000,
      logger: false
    })
    client.on('error', forget)
    client.on('close', forget)
    client.on('exists', ({ path }) => {
      if (path.toUpperCase() === 'INBOX') this.onInboxChange()
    })
    try {
      await client.connect()
    } catch (error) {
      this.rejected = !!(error as { authenticationFailed?: boolean }).authenticationFailed
      forget()
      client.close()
      throw error
    }
    this.rejected = false
    // The account may have been removed while this was connecting.
    if (this.closed) client.close()
    return client
  }

  close(): void {
    this.closed = true
    clearTimeout(this.returning)
    this.client?.then((c) => c.close(), () => {})
    this.client = null
  }

  private async inFolder<T>(path: string, work: (client: ImapFlow) => Promise<T>): Promise<T> {
    const client = await this.connect()
    const lock = await client.getMailboxLock(path)
    try {
      return await work(client)
    } finally {
      lock.release()
      // The server only tells about new mail in the folder that is open, so go back to the inbox when done elsewhere.
      clearTimeout(this.returning)
      if (path.toUpperCase() !== 'INBOX' && !this.closed) this.returning = setTimeout(this.onInboxChange, 1000).unref()
    }
  }

  async signIn(): Promise<void> {
    await this.connect()
  }

  async listFolders(): Promise<FolderInput[]> {
    const client = await this.connect()
    const list = await client.list({ statusQuery: { unseen: true } })
    const folders = list.map((f) => ({
      segments: [...f.parent, f.name],
      path: f.path,
      name: f.name,
      depth: f.parent.length,
      specialUse: f.path.toUpperCase() === 'INBOX' ? '\\Inbox' : (f.specialUse ?? null),
      selectable: !f.flags.has('\\Noselect') && !f.flags.has('\\NonExistent'),
      unread: f.status?.unseen ?? 0
    }))
    // Well-known folders first, then the rest as a tree: each parent directly before its children.
    const rank = (f: FolderInput) => {
      const index = SPECIAL_ORDER.indexOf(f.specialUse ?? '')
      return index < 0 ? SPECIAL_ORDER.length : index
    }
    return folders
      .sort((a, b) => {
        if (rank(a) !== rank(b)) return rank(a) - rank(b)
        for (let i = 0; i < Math.min(a.segments.length, b.segments.length); i++) {
          const order = a.segments[i]!.localeCompare(b.segments[i]!)
          if (order) return order
        }
        return a.segments.length - b.segments.length
      })
      .map(({ segments: _, ...folder }) => folder)
  }

  /**
   * Looks at who recent sent messages are from, then at how recent inbox messages address the owner.
   */
  async findOwnerName(email: string): Promise<string | undefined> {
    const folders = await this.listFolders()
    const own = email.toLowerCase()
    for (const [specialUse, field] of [['\\Sent', 'from'], ['\\Inbox', 'to']] as const) {
      const folder = folders.find((f) => f.specialUse === specialUse && f.selectable)
      if (!folder) continue
      const name = await this.inFolder(folder.path, async (client) => {
        const total = client.mailbox ? client.mailbox.exists : 0
        if (total === 0) return undefined
        let latest: string | undefined
        for await (const m of client.fetch(`${Math.max(1, total - 29)}:*`, { envelope: true })) {
          const match = m.envelope?.[field]?.find((a) => a.address?.toLowerCase() === own)?.name?.trim()
          // Some programs repeat the address where the name belongs.
          if (match && !match.includes('@')) latest = match
        }
        return latest
      })
      if (name) return name
    }
    return undefined
  }

  /** Brings the cached part of a folder up to date: new mail, changed flags, deletions. */
  async syncFolder(store: Store, folderId: number, path: string): Promise<boolean> {
    await this.inFolder(path, async (client) => {
      const mailbox = client.mailbox
      if (!mailbox) throw new Error(`Can't open ${path}.`)
      store.checkUidValidity(folderId, String(mailbox.uidValidity))
      // Null the first time. What is there then isn't new mail.
      const last = store.lastUid(folderId)

      const cached = store.uids(folderId)
      if (cached.length > 0) {
        const known = new Set(cached)
        const flags = new Map<number, Marks>()
        const oldest = cached[0]!
        let firstNew = Infinity
        if (mailbox.exists > 0) {
          for await (const m of client.fetch(`${oldest}:*`, { uid: true, flags: true }, { uid: true })) {
            // "n:*" always matches the last message, even when its UID is below n.
            if (m.uid < oldest) continue
            if (!known.has(m.uid)) firstNew = Math.min(firstNew, m.uid)
            flags.set(m.uid, toMarks(m.flags))
          }
        }
        store.updateFlags(folderId, flags)
        store.deleteMessages(folderId, cached.filter((uid) => !flags.has(uid)))
        // Mail cached by a version that didn't group conversations yet.
        for (const uids of batches(store.unlinked(folderId))) await this.download(client, store, folderId, uids, true, last)
        if (firstNew !== Infinity) await this.download(client, store, folderId, `${firstNew}:*`, true, last)
      }
      const have = store.uids(folderId)
      if (have.length === 0 && mailbox.exists > 0) {
        await this.download(client, store, folderId, `${Math.max(1, mailbox.exists - FIRST_MESSAGES + 1)}:*`, false, last)
      } else if (have.length < FIRST_MESSAGES && mailbox.exists > have.length) {
        await this.downloadOlder(client, store, folderId, FIRST_MESSAGES - have.length)
      }
      store.setLastUid(folderId, Math.max(last ?? 0, store.uids(folderId).at(-1) ?? 0))
      const unseen = await client.search({ seen: false }, { uid: true })
      if (unseen) store.setUnread(folderId, unseen.length)
    })
    return false
  }

  /** Downloads the next page of headers before the oldest cached message. False when there are none. */
  async loadOlder(store: Store, folderId: number, path: string): Promise<boolean> {
    return this.inFolder(path, (client) => this.downloadOlder(client, store, folderId, PAGE))
  }

  /** Downloads up to `count` messages from before the oldest cached one. False when none are left after that. */
  private async downloadOlder(client: ImapFlow, store: Store, folderId: number, count: number): Promise<boolean> {
    const oldest = store.uids(folderId)[0]
    if (oldest === undefined || oldest <= 1) return false
    const older = (await client.search({ uid: `1:${oldest - 1}` }, { uid: true })) || []
    if (older.length === 0) return false
    const page = older.sort((a, b) => a - b).slice(-count)
    await this.download(client, store, folderId, `${page[0]}:${page.at(-1)}`, true)
    return older.length > count
  }

  /** Messages after `last` have just arrived. */
  private async download(client: ImapFlow, store: Store, folderId: number, range: string, uid: boolean, last: number | null = null): Promise<void> {
    const messages: MessageInput[] = []
    for await (const m of client.fetch(range, HEADERS, { uid })) messages.push(toMessage(m))
    store.saveMessages(folderId, messages, new Set(last === null ? [] : messages.map((m) => m.uid).filter((n) => n > last)))
  }

  async fetchSource({ path, uid }: MessageLocation): Promise<Buffer> {
    const source = await this.inFolder(path, async (client) => {
      const message = await client.fetchOne(String(uid), { source: true }, { uid: true })
      return message ? message.source : undefined
    })
    if (!source) throw new Error('This message is no longer on the server.')
    return source
  }

  /** Runs `change` on batches of messages that share a folder. */
  private async change(
    messages: MessageLocation[], failure: string, change: (client: ImapFlow, uids: string) => Promise<unknown>
  ): Promise<void> {
    const { path, uidValidity } = messages[0]!
    await this.inFolder(path, async (client) => {
      // After the server renumbered a folder, the cached numbers belong to other messages.
      if (!client.mailbox || String(client.mailbox.uidValidity) !== uidValidity) {
        throw new Error('This folder changed on the server. Refresh it and try again.')
      }
      for (const uids of batches(messages.map((m) => m.uid))) {
        if (!(await change(client, uids))) throw new Error(failure)
      }
    })
  }

  async setFlag(messages: MessageLocation[], flag: Flag, on: boolean): Promise<void> {
    const name = { seen: '\\Seen', flagged: '\\Flagged' }[flag]
    await this.change(messages, 'The mail server did not save the change.', (client, uids) => setMark(client, uids, name, on))
  }

  async setKeyword(messages: MessageLocation[], keyword: string, on: boolean): Promise<boolean> {
    let stored = true
    await this.change(messages, 'The mail server did not save the change.', async (client, uids) => {
      const allowed = client.mailbox && client.mailbox.permanentFlags
      const accepted = !allowed || allowed.has('\\*') || [...allowed].some((f) => f.toLowerCase() === keyword)
      const done = (accepted || !on) && (await setMark(client, uids, keyword, on))
      if (done) return true
      stored = false
      // Refused, unlike when the connection broke. A tag that was accepted has to come off there too.
      return client.usable && (on || !accepted)
    })
    return stored
  }

  async move(messages: MessageLocation[], path: string): Promise<void> {
    await this.change(messages, 'The mail server did not move the messages.', (client, uids) =>
      client.messageMove(uids, path, { uid: true }))
  }

  async delete(messages: MessageLocation[]): Promise<void> {
    await this.change(messages, 'The mail server did not delete the messages.', (client, uids) =>
      client.messageDelete(uids, { uid: true }))
  }

  async markAllSeen(path: string): Promise<void> {
    await this.inFolder(path, async (client) => {
      const unseen = (await client.search({ seen: false }, { uid: true })) || []
      for (const uids of batches(unseen)) {
        const done = await client.messageFlagsAdd(uids, ['\\Seen'], { uid: true })
        if (!done) throw new Error('The mail server did not mark the messages as read.')
      }
    })
  }

  async append(path: string, message: Buffer, flags: string[]): Promise<void> {
    const client = await this.connect()
    if (!(await client.append(path, message, flags))) throw new Error('The mail server did not save the copy.')
  }
}
