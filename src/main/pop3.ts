import { connect as connectPlain, isIP, type Socket } from 'node:net'
import { connect as connectTls } from 'node:tls'
import { simpleParser, type AddressObject } from 'mailparser'
import { type Address, FIRST_MESSAGES, type ServerSettings } from '../shared/types.ts'
import { messageIds, PAGE, type Credentials, type MailConnection } from './connection.ts'
import type { FolderInput, MessageInput, MessageLocation, Store } from './store.ts'

const TIMEOUT = 30_000
/** How many of the first messages one visit gets: they come one by one, and nothing else can use the mailbox meanwhile. */
const VISIT = 250
const END = Buffer.from('\r\n.\r\n')

/** The server answered a command with -ERR. */
class Refused extends Error {}

const failure = (message: string, details: object) => Object.assign(new Error(message), details)

/** One signed-in visit to a POP3 server (RFC 1939). Commands must be sent one at a time. */
class Session {
  private socket!: Socket
  private chunks: Buffer[] = []
  private tail = Buffer.alloc(0)
  private waiting: { multiline: boolean; resolve(data: Buffer): void; reject(error: Error): void } | null = null
  private ended: Error | null = null
  private quitting = false
  private server: ServerSettings

  constructor(server: ServerSettings) {
    this.server = server
    const { host, port, security } = server
    this.attach(security === 'tls' ? connectTls({ host, port, servername: this.servername() }) : connectPlain({ host, port }))
  }

  private servername(): string | undefined {
    return isIP(this.server.host) ? undefined : this.server.host
  }

  private attach(socket: Socket): void {
    this.socket = socket
    socket.setTimeout(TIMEOUT, () => socket.destroy(failure('Timed out', { code: 'ETIMEDOUT' })))
    socket.on('error', (error) => this.end(error))
    socket.on('close', () => this.end(failure('Connection closed', { code: 'ECONNRESET' })))
    socket.on('data', (chunk: Buffer) => {
      this.chunks.push(chunk)
      this.tail = Buffer.concat([this.tail, chunk.subarray(-END.length)]).subarray(-END.length)
      this.deliver()
    })
  }

  private end(error: Error): void {
    this.ended ??= error
    this.waiting?.reject(this.ended)
    this.waiting = null
  }

  abort(error: Error): void {
    this.end(error)
    this.socket.destroy()
  }

  /** Hands over the reply once it is complete. Only one is ever outstanding, so it ends where the data ends. */
  private deliver(): void {
    if (!this.waiting || this.tail.at(-1) !== 10) return
    const accepted = this.chunks[0]![0] === 43 // "+"
    if (accepted && this.waiting.multiline && !this.tail.equals(END)) return
    const { resolve } = this.waiting
    const data = Buffer.concat(this.chunks)
    this.waiting = null
    this.chunks = []
    this.tail = Buffer.alloc(0)
    resolve(data)
  }

  private async reply(multiline = false): Promise<Buffer> {
    if (this.ended) throw this.ended
    const data = await new Promise<Buffer>((resolve, reject) => {
      this.waiting = { multiline, resolve, reject }
      this.deliver()
    })
    const lineEnd = data.indexOf(10) + 1
    const status = data.toString('utf8', 0, lineEnd).trim()
    if (!status.startsWith('+OK')) throw new Refused(status.replace(/^-ERR\s*/, '') || 'The mail server refused the request.')
    return data.subarray(lineEnd)
  }

  private send(command: string, multiline = false): Promise<Buffer> {
    // A line break would let the rest of a username or password act as another command.
    if (/[\r\n]/.test(command)) throw new Error('The username and password must be a single line.')
    if (!this.ended) this.socket.write(`${command}\r\n`)
    return this.reply(multiline)
  }

  /** Sends a command whose reply is a text block. Lines starting with a dot arrive with it doubled. */
  private async read(command: string): Promise<Buffer> {
    const block = (await this.send(command, true)).subarray(0, -3)
    if (!block.includes('..')) return block
    return Buffer.from(block.toString('latin1').replace(/(^|\r\n)\.\./g, '$1.'), 'latin1')
  }

  async signIn(username: string, password: string): Promise<void> {
    await this.reply()
    if (this.server.security === 'starttls') await this.encrypt()
    try {
      await this.send(`USER ${username}`)
      await this.send(`PASS ${password}`)
    } catch (error) {
      if (!(error instanceof Refused)) throw error
      if (/^\[IN-USE\]/i.test(error.message)) throw failure(error.message, { code: 'POP3_IN_USE' })
      if (/^\[(SYS\/TEMP|LOGIN-DELAY)\]/i.test(error.message)) throw failure(error.message, { code: 'POP3_BUSY' })
      throw failure(error.message, { authenticationFailed: true })
    }
  }

  /** Never continues unencrypted: a stripped STLS must not expose the password. */
  private async encrypt(): Promise<void> {
    let extra: Buffer
    try {
      extra = await this.send('STLS')
    } catch (error) {
      throw error instanceof Refused ? failure(error.message, { tlsFailed: true }) : error
    }
    // Anything sent along before encryption started could have been planted.
    if (extra.length > 0) throw failure('Unexpected data before encryption', { tlsFailed: true })
    const plain = this.socket
    plain.removeAllListeners('data')
    plain.setTimeout(0)
    const secure = connectTls({ socket: plain, servername: this.servername() })
    this.attach(secure)
    await new Promise<void>((resolve, reject) => {
      secure.once('secureConnect', resolve)
      secure.once('error', reject)
      secure.once('close', () => reject(this.ended))
    })
  }

  /** The permanent id of each message with its number in this session, oldest first. */
  async list(): Promise<Map<string, number>> {
    let block: Buffer
    try {
      block = await this.read('UIDL')
    } catch (error) {
      if (error instanceof Refused) throw new Error(`${this.server.host} does not support message IDs (UIDL), which this app needs.`)
      throw error
    }
    const ids = new Map<string, number>()
    for (const line of block.toString('latin1').split('\r\n')) {
      const [, number, id] = /^(\d+)\s+(\S+)/.exec(line) ?? []
      if (id) ids.set(id, Number(number))
    }
    return ids
  }

  message(number: number): Promise<Buffer> {
    return this.read(`RETR ${number}`)
  }

  /** Just the headers, or the whole message from servers without TOP. Undefined if it can't be read. */
  async headers(number: number): Promise<Buffer | undefined> {
    for (const command of [`TOP ${number} 0`, `RETR ${number}`]) {
      try {
        return await this.read(command)
      } catch (error) {
        if (!(error instanceof Refused)) throw error
      }
    }
    return undefined
  }

  /**
   * Deletes messages, all or none: the server only acts on it when the session ends properly,
   * so nothing else can follow.
   */
  async delete(numbers: number[]): Promise<void> {
    try {
      for (const number of numbers) await this.send(`DELE ${number}`)
      this.quitting = true
      await this.send('QUIT')
    } catch (error) {
      this.abort(error as Error)
      throw error
    }
  }

  /** Signs out, which also releases the server's lock on the mailbox. */
  async quit(): Promise<void> {
    if (!this.ended && !this.quitting) {
      this.socket.setTimeout(3000)
      await this.send('QUIT').catch(() => {})
    }
    this.socket.destroy()
  }
}

const addresses = (field?: AddressObject | AddressObject[]): Address[] =>
  [field ?? []].flat().flatMap((f) => f.value)
    .flatMap((a) => a.group ?? [a])
    .map((a) => ({ name: a.name ?? '', address: a.address ?? '' }))

export async function toMessage(uid: number, uidl: string | undefined, source: Buffer): Promise<MessageInput> {
  const mail = await simpleParser(source)
  // Each server that passed the message on added a line ending in "; <date>", the latest first.
  const received = /^received:[^;]*;\s*(.+)$/is.exec(mail.headerLines.find((h) => h.key === 'received')?.line ?? '')?.[1]
  const time = mail.date?.getTime() || Date.parse(received ?? '') || Date.now()
  const type = mail.headers.get('content-type') as { value?: string } | undefined
  return {
    uid, uidl,
    messageId: mail.messageId ?? null,
    references: messageIds(...[mail.references ?? []].flat(), mail.inReplyTo),
    subject: mail.subject ?? '',
    from: addresses(mail.from)[0] ?? { name: '', address: '' },
    to: addresses(mail.to),
    cc: addresses(mail.cc),
    date: time,
    // POP3 has no read or flagged marks and no tags: they are kept on this computer only.
    seen: false,
    flagged: false,
    keywords: [],
    // The headers only hint at this; opening the message settles it.
    hasAttachments: type?.value === 'multipart/mixed'
  }
}

/**
 * One account's POP3 mailbox: a single inbox. Signs in for each task, because a session never shows
 * mail that arrived after it began and usually locks out other programs.
 */
export class Pop3Connection implements MailConnection {
  private server: ServerSettings
  private credentials: Credentials
  private session: Session | null = null
  private last: Promise<unknown> = Promise.resolve()
  private closed: Error | null = null

  constructor(server: ServerSettings, credentials: Credentials) {
    this.server = server
    this.credentials = credentials
  }

  /** Runs `work` in its own session, after any earlier one has ended. */
  private visit<T>(work: (session: Session) => Promise<T>): Promise<T> {
    const result = this.last.then(async () => {
      const auth = await this.credentials(false)
      if (!('pass' in auth)) throw new Error('POP3 accounts sign in with a password.')
      if (this.closed) throw this.closed
      const session = (this.session = new Session(this.server))
      try {
        await session.signIn(this.server.username, auth.pass)
        return await work(session)
      } finally {
        await session.quit()
        this.session = null
      }
    })
    this.last = result.catch(() => {})
    return result
  }

  close(): void {
    this.closed = new Error('This account was removed or changed.')
    this.session?.abort(this.closed)
  }

  async signIn(): Promise<void> {
    await this.visit((session) => session.list())
  }

  async listFolders(): Promise<FolderInput[]> {
    return [{ path: 'INBOX', name: 'Inbox', depth: 0, specialUse: '\\Inbox', selectable: true, unread: null }]
  }

  /** Looks at how recent messages address the owner, newest first. */
  findOwnerName(email: string): Promise<string | undefined> {
    return this.visit(async (session) => {
      const numbers = [...(await session.list()).values()].sort((a, b) => b - a)
      for (const number of numbers.slice(0, 30)) {
        const source = await session.headers(number)
        const to = source ? addresses((await simpleParser(source)).to) : []
        const name = to.find((a) => a.address.toLowerCase() === email.toLowerCase())?.name.trim()
        // Some programs repeat the address where the name belongs.
        if (name && !name.includes('@')) return name
      }
      return undefined
    })
  }

  syncFolder(store: Store, folderId: number): Promise<boolean> {
    return this.visit(async (session) => {
      const { listed, known, oldest } = await this.compare(session, store, folderId)
      const present = new Set(listed.map(([id]) => id))
      store.deleteMessages(folderId, [...known].filter(([id]) => !present.has(id)).map(([, uid]) => uid))
      const unlinked = new Set(store.unlinked(folderId))
      const missing = oldest === undefined
        ? listed.slice(-VISIT)
        : listed.filter(([id, number]) => (known.has(id) ? unlinked.has(known.get(id)!) : number > oldest))
      // The cache is only empty after the first time when the mailbox was, too.
      const arrived = store.lastUid(folderId) !== null && (oldest !== undefined || known.size === 0)
      await this.download(session, store, folderId, missing, arrived)
      const before = store.uidls(folderId).size
      const room = Math.min(VISIT, FIRST_MESSAGES - before)
      const older = oldest === undefined || room <= 0 ? [] : listed.filter(([, number]) => number < oldest).slice(-room)
      await this.download(session, store, folderId, older)
      const after = store.uidls(folderId).size
      // Unless the last ones can't be read, which would never end.
      const progress = oldest === undefined ? after > 0 : after > before
      store.setLastUid(folderId, 0)
      store.recountUnread(folderId)
      return progress && after < FIRST_MESSAGES && after < listed.length
    })
  }

  loadOlder(store: Store, folderId: number): Promise<boolean> {
    return this.visit(async (session) => {
      const { listed, oldest } = await this.compare(session, store, folderId)
      if (oldest === undefined) return false
      const older = listed.filter(([, number]) => number < oldest)
      await this.download(session, store, folderId, older.slice(-PAGE))
      store.recountUnread(folderId)
      return older.length > PAGE
    })
  }

  /** What the server has, what is cached, and the lowest message number that is both. */
  private async compare(session: Session, store: Store, folderId: number) {
    const listed = [...(await session.list())].sort((a, b) => a[1] - b[1])
    const known = store.uidls(folderId)
    return { listed, known, oldest: listed.find(([id]) => known.has(id))?.[1] }
  }

  private async download(session: Session, store: Store, folderId: number, wanted: [string, number][], arrived = false): Promise<void> {
    const known = store.uidls(folderId)
    let last = store.uids(folderId).at(-1) ?? 0
    const messages: MessageInput[] = []
    for (const [id, number] of wanted) {
      const source = await session.headers(number)
      if (source) messages.push(await toMessage(known.get(id) ?? ++last, id, source))
    }
    const before = new Set(known.values())
    store.saveMessages(folderId, messages, new Set(arrived ? messages.map((m) => m.uid).filter((uid) => !before.has(uid)) : []))
  }

  fetchSource(at: MessageLocation): Promise<Buffer> {
    return this.visit(async (session) => {
      const number = (await session.list()).get(at.uidl ?? '')
      if (number === undefined) throw new Error('This message is no longer on the server.')
      return session.message(number)
    })
  }

  async move(): Promise<void> {
    throw new Error('POP3 accounts have no other folders to move mail to.')
  }

  /** There is no Trash to move to: this is always permanent. */
  delete(messages: MessageLocation[]): Promise<void> {
    return this.visit(async (session) => {
      const listed = await session.list()
      const numbers = messages.map((m) => listed.get(m.uidl ?? '')).filter((n) => n !== undefined)
      if (numbers.length > 0) await session.delete(numbers)
    })
  }

  // Read and important marks are kept on this computer only.
  async setFlag(): Promise<void> {}
  async append(): Promise<void> {}
  /** The cached message keeps its tags, as a sync never replaces them. */
  async setKeyword(): Promise<boolean> { return true }
  async markAllSeen(): Promise<void> {}
}
