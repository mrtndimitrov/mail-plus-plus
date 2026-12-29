import { randomUUID } from 'node:crypto'
import {
  MAX_CHECK_SECONDS, MIN_CHECK_SECONDS,
  AI_METHODS, type Account, type AccountInput, type AccountStatus, type Address, type Contact, type Defaults, type Draft, type DraftKey, type DraftSummary, type SavedDraft, type Folder, type MailState, type MessageDetail,
  type MessagePage, type MessageQuery, type OutgoingMessage, type OutgoingServer, type Preferences, type ReplySource, type ServerSettings, type AiChoice, type TagInput, type View
} from '../shared/types.ts'
import { type Provider, PROVIDER_NAMES, providerOf } from '../shared/providers.ts'
import { parseAttachment, parseBody, type Credentials, type MailConnection, parseDraft, typedHeader } from './connection.ts'
import { discoverOutgoing } from './discover.ts'
import { describeError, describeSendError } from './errors.ts'
import type { BrowserSignIn } from './browser-sign-in.ts'
import { ImapConnection } from './imap.ts'
import { type FolderAccess, LocalFolders } from './local.ts'
import { Pop3Connection } from './pop3.ts'
import { buildLetter, deliver, isAddress, readRecipients } from './smtp.ts'
import { resolveTags } from './tags.ts'
import { trashFor } from '../shared/trash.ts'
import type { Flag, MessageLocation, Store } from './store.ts'

export interface PasswordVault {
  encrypt(password: string): Uint8Array
  decrypt(data: Uint8Array): string
}

export type SignIns = Partial<Record<Provider, BrowserSignIn>>

/** The shortest wait after a failed check, so a rejected password can't get an account locked. */
const RETRY_SECONDS = 120

/** "ivan.petrov@example.com" becomes "Ivan Petrov". */
export function nameFromAddress(email: string): string {
  const words = email.split('@')[0]!.replace(/\+.*$/, '').split(/[._-]+/).filter(Boolean)
  return words.map((w) => w[0]!.toUpperCase() + w.slice(1)).join(' ') || email
}

const open = (server: ServerSettings, credentials: Credentials, onInboxChange?: () => void): MailConnection =>
  server.protocol === 'pop3'
    ? new Pop3Connection(server, credentials)
    : new ImapConnection(server, credentials, onInboxChange)

function requireInterval(seconds: number): void {
  if (!Number.isInteger(seconds) || seconds < MIN_CHECK_SECONDS || seconds > MAX_CHECK_SECONDS) {
    throw new Error(`The time between checks must be from ${MIN_CHECK_SECONDS} to ${MAX_CHECK_SECONDS} seconds.`)
  }
}

function requireMethod(method: AiChoice): void {
  if (method !== 'off' && !AI_METHODS.includes(method)) throw new Error('Choose an AI service.')
}

function requirePort(port: number): void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('The port must be a number from 1 to 65535.')
}

/** Everything the window can ask for, across all accounts. Accounts fail independently of each other. */
export class Mail {
  private connections = new Map<number, MailConnection>()
  private status = new Map<number, AccountStatus>()
  /** When each account's last check ended. */
  private checked = new Map<number, number>()
  private running = new Map<string, Promise<void>>()
  private store: Store
  private local: LocalFolders
  private vault: PasswordVault
  private changed: () => void
  private signIns: SignIns

  constructor(store: Store, vault: PasswordVault, changed: () => void, signIns: SignIns = {}) {
    this.store = store
    this.local = new LocalFolders(store)
    this.vault = vault
    this.changed = changed
    this.signIns = signIns
  }

  state(): Omit<MailState, 'ruleProblems' | 'update'> {
    const accounts = this.store.accounts()
    return {
      defaults: this.store.defaults(),
      accounts,
      folders: this.store.folders(),
      tags: this.store.tags(),
      status: Object.fromEntries(accounts.map((a) => [a.id, this.status.get(a.id) ?? { syncing: false, error: null }]))
    }
  }

  messages(query: MessageQuery): MessagePage {
    return this.store.messages(query)
  }

  private connection(accountId: number): MailConnection {
    let connection = this.connections.get(accountId)
    if (!connection) {
      const account = this.store.account(accountId)
      if (!account) throw new Error('This account was removed.')
      connection = open(account, this.credentials(account), () => {
        const inbox = this.store.inbox(accountId)
        if (inbox) this.syncFolder(inbox).catch(() => {})
      })
      this.connections.set(accountId, connection)
    }
    return connection
  }

  /** What holds the mail of a folder: the mail server, or this computer. */
  private holder({ accountId, local }: { accountId: number; local: boolean }): FolderAccess {
    return local ? this.local : this.connection(accountId)
  }

  private credentials(account: Account): Credentials {
    const secret = () => this.vault.decrypt(this.store.secret(account.id))
    if (account.auth === 'password') return async () => ({ pass: secret() })
    return this.browserCredentials(account.auth, secret, (next, before) => {
      // Someone may have signed in again meanwhile, or removed the account.
      if (this.store.account(account.id) && secret() === before) this.store.setSecret(account.id, this.vault.encrypt(next))
    })
  }

  private browserCredentials(provider: Provider, refreshToken: () => string, replaced: (next: string, before: string) => void): Credentials {
    let accessToken: ReturnType<BrowserSignIn['accessTokens']> | undefined
    return async (retry) => {
      accessToken ??= this.requireSignIn(provider).accessTokens(refreshToken(), replaced)
      return { accessToken: await accessToken(retry) }
    }
  }

  private requireSignIn(provider: Provider): BrowserSignIn {
    const signIn = this.signIns[provider]
    if (!signIn) throw new Error(`This copy of the app is not set up for ${PROVIDER_NAMES[provider]} sign-in.`)
    return signIn
  }

  private disconnect(accountId: number): void {
    this.connections.get(accountId)?.close()
    this.connections.delete(accountId)
    this.status.delete(accountId)
  }

  /** Runs `work` once at a time per key; callers that arrive meanwhile share the result. */
  private once(key: string, work: () => Promise<void>): Promise<void> {
    let run = this.running.get(key)
    if (!run) {
      run = work().finally(() => this.running.delete(key))
      this.running.set(key, run)
    }
    return run
  }

  private syncFolder(folder: Folder): Promise<void> {
    return this.once(`folder:${folder.id}`, async () => {
      while (await this.holder(folder).syncFolder(this.store, folder.id, folder.path)) this.changed()
      this.changed()
    })
  }

  /** Refreshes an account's folder list and inbox. Failures land in the account's status. */
  syncAccount(account: Account): Promise<void> {
    return this.once(`account:${account.id}`, async () => {
      const connection = () => this.connection(account.id)
      const setStatus = (status: AccountStatus) => {
        if (!this.store.account(account.id)) return
        this.status.set(account.id, status)
        this.changed()
      }
      setStatus({ syncing: true, error: this.status.get(account.id)?.error ?? null })
      try {
        const folders = await connection().listFolders()
        if (!this.store.account(account.id)) return
        this.store.replaceFolders(account.id, folders)
        if (account.protocol === 'pop3') this.store.localSent(account.id)
        const inbox = this.store.inbox(account.id)
        // Answers sent from other devices belong to the conversations in the inbox. A problem there is shown when Sent is opened.
        const sent = this.store.folders().find((f) => f.accountId === account.id && f.specialUse === '\\Sent' && f.selectable && !f.local)
        if (sent) await this.syncFolder(sent).catch(() => {})
        // Last, as the connection stays there and hears of new mail.
        if (inbox) await this.syncFolder(inbox)
        setStatus({ syncing: false, error: null })
      } catch (error) {
        setStatus({ syncing: false, error: describeError(error, account) })
      } finally {
        this.checked.set(account.id, Date.now())
      }
    })
  }

  /** Starts a check of every account that has waited long enough. Meant to be called often. */
  checkDue(now = Date.now()): void {
    for (const account of this.store.accounts()) {
      const wait = this.status.get(account.id)?.error ? Math.max(RETRY_SECONDS, account.checkSeconds) : account.checkSeconds
      const last = this.checked.get(account.id)
      if (last === undefined || now - last >= wait * 1000) void this.syncAccount(account)
    }
  }

  async syncAll(): Promise<void> {
    await Promise.all(this.store.accounts().map((a) => this.syncAccount(a)))
  }

  async sync(view: View): Promise<void> {
    if (view === 'inbox') return this.syncAll()
    const folder = this.store.folder(view)
    if (folder?.selectable) await this.explain(folder.accountId, () => this.syncFolder(folder))
  }

  private foldersIn(view: View): Folder[] {
    return view === 'inbox'
      ? this.store.folders().filter((f) => f.specialUse === '\\Inbox')
      : [this.store.folder(view)].filter((f) => f !== undefined)
  }

  /** Marks what it can: an account that fails keeps its unread mail and is reported at the end. */
  async markAllRead(view: View): Promise<void> {
    const results = await Promise.allSettled(this.foldersIn(view).filter((f) => f.unread > 0).map(async (f) => {
      await this.explain(f.accountId, () => this.holder(f).markAllSeen(f.path))
      this.store.markAllSeen(f.id)
    }))
    this.changed()
    const failed = results.find((r) => r.status === 'rejected')
    if (failed) throw failed.reason
  }

  async loadOlder(view: View): Promise<boolean> {
    const folders = this.foldersIn(view)
    const results = await Promise.allSettled(folders.map((f) =>
      this.explain(f.accountId, () => this.holder(f).loadOlder(this.store, f.id, f.path))))
    this.changed()
    const failed = results.find((r) => r.status === 'rejected')
    if (failed && results.every((r) => r.status === 'rejected')) throw failed.reason
    return results.some((r) => r.status === 'rejected' || r.value)
  }

  async message(id: number): Promise<MessageDetail> {
    const cached = this.store.message(id)
    if (cached) return cached
    const at = this.locate(id)
    const source = await this.explain(at.accountId, () => this.holder(at).fetchSource(at))
    this.store.saveBody(id, await parseBody(source))
    const message = this.store.message(id)
    if (!message) throw new Error('This message was deleted.')
    return message
  }

  /** Runs `work` once per folder. One that fails doesn't stop the others and is reported at the end. */
  private async perFolder(ids: number[], work: (folder: Folder, messages: MessageLocation[]) => Promise<void>): Promise<void> {
    const folders = Map.groupBy(this.store.locations(ids), (m) => m.folderId)
    const results = await Promise.allSettled([...folders].map(async ([id, messages]) => {
      const folder = this.store.folder(id)!
      await this.explain(folder.accountId, () => work(folder, messages))
    }))
    const failed = results.find((r) => r.status === 'rejected')
    if (failed) throw failed.reason
  }

  setFlag(ids: number[], flag: Flag, on: boolean): Promise<void> {
    return this.mark(ids, on, (ids, on) => this.store.setFlag(ids, flag, on),
      (connection, messages) => connection.setFlag(messages, flag, on))
  }

  async setTag(ids: number[], tagId: number, on: boolean): Promise<void> {
    const keyword = this.store.tags().find((t) => t.id === tagId)?.keyword
    if (!keyword) throw new Error('This tag was removed.')
    await this.mark(ids, on, (ids, on) => this.store.setKeyword(ids, keyword, on),
      async (connection, messages) => {
        const stored = await connection.setKeyword(messages, keyword, on)
        this.store.setLocalTag(messages.map((m) => m.id), keyword, on && !stored)
      })
  }

  setTags(tags: TagInput[]): void {
    this.store.replaceTags(resolveTags(tags, this.store.tags()))
    this.changed()
  }

  /** Shows at once, and is undone where the server doesn't accept it. `here` returns the ids it changed. */
  private async mark(
    ids: number[], on: boolean, here: (ids: number[], on: boolean) => number[],
    there: (connection: FolderAccess, messages: MessageLocation[]) => Promise<void>
  ): Promise<void> {
    const changing = here(ids, on)
    if (changing.length === 0) return
    this.changed()
    await this.perFolder(changing, async (folder, messages) => {
      let result = on
      try {
        await there(this.holder(folder), messages)
      } catch (error) {
        result = !on
        throw error
      } finally {
        // Also after success: a sync that was already running may have restored the old state.
        if (here(messages.map((m) => m.id), result).length > 0) this.changed()
      }
    })
  }

  async deleteMessages(ids: number[], permanently: boolean): Promise<void> {
    const folders = this.store.folders()
    await this.perFolder(ids, async (folder, messages) => {
      const trash = trashFor(folders, folder.id)
      if (!trash && !permanently) throw new Error('These messages can only be deleted permanently. Try again to confirm it.')
      const connection = this.holder(folder)
      await this.takeOut(folder, messages, () => (trash ? connection.move(messages, trash.path) : connection.delete(messages)))
    })
  }

  /** Moves messages to another folder of the same account. Those already there stay as they are. */
  async moveMessages(ids: number[], folderId: number): Promise<void> {
    const target = this.store.folder(folderId)
    if (!target?.selectable) throw new Error('This folder no longer exists.')
    if (target.local) throw new Error("Mail can't be moved to a folder that is kept only on this computer.")
    const moving = this.store.locations(ids).filter((m) => m.folderId !== folderId)
    if (moving.some((m) => m.accountId !== target.accountId)) {
      throw new Error('Messages can only be moved to a folder of their own account.')
    }
    // It is there because the person wants it to be, so the rules must not take it away again.
    if (target.specialUse === '\\Inbox') this.store.keepFromRules(moving.map((m) => m.id), folderId)
    try {
      await this.perFolder(moving.map((m) => m.id), (folder, messages) =>
        this.takeOut(folder, messages, () => this.holder(folder).move(messages, target.path)))
    } finally {
      // Shows them there. Moved messages get new numbers, so they have to be looked up.
      if (moving.length > 0) this.syncFolder(target).catch(() => {})
    }
  }

  /** Runs `work`, which removes messages from their folder on the server, then drops them here too. */
  private async takeOut(folder: Folder, messages: MessageLocation[], work: () => Promise<void>): Promise<void> {
    try {
      await work()
    } catch (error) {
      // Part of them may be gone.
      this.syncFolder(folder).catch(() => {})
      throw error
    }
    this.store.deleteMessages(folder.id, messages.map((m) => m.uid))
    this.changed()
  }

  async attachment(messageId: number, index: number): Promise<Buffer> {
    const at = this.locate(messageId)
    return parseAttachment(await this.explain(at.accountId, () => this.holder(at).fetchSource(at)), index)
  }

  async replySource(id: number): Promise<ReplySource> {
    let headers = this.store.replyHeaders(id)
    if (!headers) {
      const at = this.locate(id)
      const source = await this.explain(at.accountId, () => this.holder(at).fetchSource(at))
      this.store.saveBody(id, await parseBody(source))
      headers = this.store.replyHeaders(id)
    }
    if (!headers) throw new Error('This message was deleted.')
    return { message: await this.message(id), ...headers }
  }

  /** Resolves once the server took the message. Problems after that are returned: sending again would send it twice. */
  async send(message: OutgoingMessage, draft?: DraftKey): Promise<string[]> {
    const account = this.store.account(message.accountId)
    if (!account) throw new Error('This account was removed.')
    const [to, cc, bcc, replyTo] = [message.to, message.cc, message.bcc, message.replyTo].map(readRecipients) as [Address[], Address[], Address[], Address[]]
    const recipients = [...new Set([...to, ...cc, ...bcc].map((a) => a.address))]
    if (recipients.length === 0) throw new Error('Add at least one recipient.')

    const attachments = await this.withContent(message)
    const { sent, copy } = await buildLetter({
      from: { name: account.name, address: account.email }, to, cc, bcc, replyTo, subject: message.subject, html: message.html, text: message.text,
      attachments, inReplyTo: message.inReplyTo, references: message.references
    })

    const server = await this.outgoing(account)
    let refused: string[]
    try {
      refused = await deliver(server, account.username, this.credentials(account), { from: account.email, to: recipients }, sent)
    } catch (error) {
      throw new Error(describeSendError(error, server.host, account.auth))
    }
    this.store.wroteTo(account.id, [...to, ...cc, ...bcc].filter((a) => !refused.includes(a.address)), Date.now())
    const problems = refused.length > 0 ? [`${server.host} did not accept ${refused.join(', ')}. The others will get the message.`] : []
    try {
      await this.keepCopy(account, server, copy)
    } catch (error) {
      problems.push(`No copy was saved in the Sent folder: ${describeError(error, account)}`)
    }
    if (draft) {
      this.store.deleteDraft(draft.id)
      try {
        await this.removeDraft(draft.replaces)
      } catch (error) {
        problems.push(`It is still in the Drafts folder too: ${(error as Error).message}`)
      }
    }
    return problems
  }

  private withContent(message: OutgoingMessage): Promise<{ filename: string; content: Uint8Array }[]> {
    return Promise.all(message.attachments.map(async (a) => ({
      filename: a.filename, content: 'content' in a ? a.content : await this.attachment(a.messageId, a.index)
    })))
  }

  drafts(): DraftSummary[] {
    return this.store.drafts()
  }

  async loadDraft(id: string, messageId: number | null): Promise<Draft> {
    if (messageId === null) {
      const draft = this.store.draft(id)
      if (!draft) throw new Error('This draft was deleted.')
      return draft
    }
    const at = this.locate(messageId)
    const source = await this.explain(at.accountId, () => this.holder(at).fetchSource(at))
    return { id, replaces: messageId, message: await parseDraft(source, at.accountId) }
  }

  keepDraft(draft: Draft, files: boolean): void {
    this.store.keepDraft(draft, files)
  }

  discardDraft(id: string): void {
    this.store.deleteDraft(id)
    this.changed()
  }

  async saveDraft(draft: Draft): Promise<SavedDraft> {
    const { message } = draft
    const account = this.store.account(message.accountId)
    if (!account) throw new Error('This account was removed.')
    // Whatever happens next, it is safe here.
    this.store.keepDraft(draft, true)
    const folder = this.store.folders().find((f) => f.accountId === account.id && f.specialUse === '\\Drafts' && f.selectable)
    const messageId = `<${randomUUID()}@draft>`
    try {
      // Also for a draft that stays here: the forwarded message may be deleted before it is sent.
      const attachments = await this.withContent(message)
      if (!folder) {
        this.store.keepDraft({ ...draft, message: { ...message, attachments } }, true)
        return { replaces: draft.replaces, local: true, problem: null }
      }
      let complete = true
      const read = (line: string) => {
        try {
          return readRecipients(line)
        } catch {
          complete = false
          return []
        }
      }
      const [to, cc, bcc, replyTo] = [message.to, message.cc, message.bcc, message.replyTo].map(read) as [Address[], Address[], Address[], Address[]]
      const { copy } = await buildLetter({
        from: { name: account.name, address: account.email }, to, cc, bcc, replyTo, subject: message.subject, html: message.html, text: message.text,
        attachments, inReplyTo: message.inReplyTo, references: message.references, messageId, headers: complete ? {} : typedHeader(message)
      })
      await this.explain(account.id, () => this.connection(account.id).append(folder.path, copy, ['\\Draft', '\\Seen']))
    } catch (error) {
      return { replaces: draft.replaces, local: true, problem: (error as Error).message }
    }
    this.store.deleteDraft(draft.id)
    // The older version goes last. One too many is better than none.
    await this.removeDraft(draft.replaces).catch(() => {})
    let saved: number | null = null
    // A sync that was already running may have missed it.
    for (let i = 0; i < 2 && saved === null; i++) {
      await this.syncFolder(folder).catch(() => {})
      saved = this.store.byMessageId(folder.id, messageId)
    }
    return { replaces: saved, local: false, problem: null }
  }

  /** Deletes an older version of a draft from its Drafts folder. */
  private async removeDraft(messageId: number | null): Promise<void> {
    const [at] = this.store.locations(messageId === null ? [] : [messageId])
    const folder = at && this.store.folder(at.folderId)
    if (folder?.specialUse !== '\\Drafts') return
    await this.explain(folder.accountId, () => this.takeOut(folder, [at!], () => this.holder(folder).delete([at!])))
  }

  orderAccounts(ids: number[]): void {
    this.store.orderAccounts(ids)
    this.changed()
  }

  contacts(accountId: number): Contact[] {
    return this.store.contacts(accountId)
  }

  saveContact(accountId: number, contact: Address, before: string | null): void {
    const [name, address] = [contact.name.trim(), contact.address.trim().toLowerCase()]
    if (!isAddress(address)) throw new Error('Enter a full email address.')
    if (address !== before && this.store.contacts(accountId).some((c) => c.address === address)) throw new Error(`${address} is already on the list.`)
    this.store.saveContact(accountId, { name, address }, before)
  }

  shareContact(accountId: number, address: string, shared: boolean): void {
    const contact = this.store.contacts(accountId).find((c) => c.address === address)
    if (!contact) throw new Error(`${address} is no longer on the list.`)
    this.store.shareContact(accountId, contact, shared)
  }

  removeContact(accountId: number, address: string): void {
    this.store.removeContact(accountId, address)
  }

  /** The server that sends for this account. It is looked up once, the first time it is needed. */
  private async outgoing(account: Account): Promise<OutgoingServer> {
    if (account.outgoing) return account.outgoing
    const found = await discoverOutgoing(account.email, account.host)
    if (!found) throw new Error(`Can't find the outgoing server for ${account.email}. Enter it in the settings of this account.`)
    this.store.setOutgoing(account.id, found)
    this.changed()
    return found
  }

  private async keepCopy(account: Account, server: OutgoingServer, copy: Buffer): Promise<void> {
    // POP3 gives no access to the Sent folder, so the copy stays here.
    if (account.protocol === 'pop3') {
      await this.local.add(this.store.localSent(account.id).id, copy)
      return this.changed()
    }
    const folder = this.store.folders().find((f) => f.accountId === account.id && f.specialUse === '\\Sent' && f.selectable && !f.local)
    if (!folder) throw new Error('This account has none.')
    // Gmail and Microsoft do this themselves.
    if (server.host.toLowerCase() !== 'smtp.gmail.com' && providerOf(server.host) !== 'microsoft') await this.connection(account.id).append(folder.path, copy, ['\\Seen'])
    this.syncFolder(folder).catch(() => {})
  }

  async addAccount(input: AccountInput): Promise<Account> {
    const account = this.clean(input)
    this.refuseDuplicate(account)
    const name = await this.verify(account, async () => ({ pass: account.password }))
    account.name ||= name
    const added = this.store.addAccount(account, this.vault.encrypt(account.password))
    this.changed()
    void this.syncAccount(added)
    return added
  }

  /** Adds an account after a sign-in in the browser, or renews the sign-in of the existing account `accountId`. */
  async signInWith(provider: Provider, email: string, accountId?: number): Promise<Account> {
    const signIn = this.requireSignIn(provider)
    const session = await signIn.signIn(email)
    const credentials = this.browserCredentials(provider, () => session.refreshToken, (next) => { session.refreshToken = next })
    const settings = { ...signIn.imap, protocol: 'imap' as const, email: session.email, username: session.username, name: session.name }

    if (accountId === undefined) {
      this.refuseDuplicate(settings)
      settings.name = await this.verify(settings, credentials, provider)
      const added = this.store.addAccount(settings, this.vault.encrypt(session.refreshToken), provider)
      this.changed()
      void this.syncAccount(added)
      return added
    }

    const account = this.store.account(accountId)
    if (!account) throw new Error('This account was removed.')
    if (account.username.toLowerCase() !== session.username.toLowerCase()) {
      throw new Error(`You signed in as ${session.email}, but this account is ${account.email}. Try again and choose ${account.email}.`)
    }
    await this.verify(settings, credentials, provider)
    this.store.setSecret(accountId, this.vault.encrypt(session.refreshToken))
    await this.reconnect(accountId)
    return account
  }

  cancelSignIn(): void {
    for (const signIn of Object.values(this.signIns)) signIn.cancel()
  }

  async updateAccount(id: number, input: AccountInput): Promise<void> {
    const account = this.clean(input)
    const current = this.store.account(id)
    if (!current) throw new Error('This account was removed.')
    if (current.auth !== 'password') throw new Error(`${PROVIDER_NAMES[current.auth]} accounts have no server settings to change.`)
    account.name ||= account.email
    account.password ||= this.vault.decrypt(this.store.secret(id))
    await this.verify(account, async () => ({ pass: account.password }))
    this.store.updateAccount(id, account, this.vault.encrypt(account.password))
    await this.reconnect(id)
  }

  /** Starts over with the stored settings, after they changed. */
  private async reconnect(id: number): Promise<void> {
    this.disconnect(id)
    this.changed()
    // A sync over the old connection may still be failing; start after it is done.
    await this.running.get(`account:${id}`)
    const updated = this.store.account(id)
    if (updated) void this.syncAccount(updated)
  }

  /** Checks accounts that were set up from a file, and shows everything else that came with them. */
  restart(ids: number[]): void {
    this.changed()
    for (const id of ids) void this.reconnect(id)
  }

  setPreferences(id: number, change: Partial<Preferences>): void {
    const account = this.store.account(id)
    if (!account) throw new Error('This account was removed.')
    const next: Preferences = { name: account.name, outgoing: account.outgoing, countUnread: account.countUnread, ...account.own, ...change }
    next.name = next.name.trim()
    if (!next.name) throw new Error('Enter a name for this account.')
    if (next.checkSeconds !== null) requireInterval(next.checkSeconds)
    if (next.ai !== null) requireMethod(next.ai)
    if (next.outgoing) {
      next.outgoing = { ...next.outgoing, host: next.outgoing.host.trim() }
      if (!next.outgoing.host) throw new Error('Enter the name of the outgoing mail server.')
      requirePort(next.outgoing.port)
    }
    this.store.setPreferences(id, next)
    this.changed()
  }

  setDefaults(defaults: Defaults): void {
    requireInterval(defaults.checkSeconds)
    requireMethod(defaults.ai)
    this.store.setDefaults(defaults)
    this.changed()
  }

  removeAccount(id: number): void {
    this.disconnect(id)
    this.store.removeAccount(id)
    this.changed()
  }

  close(): void {
    for (const connection of this.connections.values()) connection.close()
    this.connections.clear()
  }

  private locate(messageId: number) {
    const [location] = this.store.locations([messageId])
    if (!location) throw new Error('This message was deleted.')
    return location
  }

  private refuseDuplicate({ host, username }: { host: string; username: string }): void {
    const twin = this.store.accounts().find((a) => a.host === host && a.username.toLowerCase() === username.toLowerCase())
    if (twin) throw new Error(`${twin.email} is already added.`)
  }

  private clean(input: AccountInput): AccountInput {
    const account = { ...input }
    for (const key of ['name', 'email', 'host', 'username'] as const) account[key] = account[key].trim()
    if (!account.email.includes('@')) throw new Error('Enter a full email address.')
    if (!account.host) throw new Error('Enter the name of the incoming mail server.')
    requirePort(account.port)
    account.username ||= account.email
    return account
  }

  /**
   * Signs in once, so a wrong password is reported in the form and never saved.
   * Resolves to the owner's name as far as it can be told.
   */
  private async verify(
    account: Omit<AccountInput, 'password'>, credentials: Credentials, auth: Account['auth'] = 'password'
  ): Promise<string> {
    const trial = open(account, credentials)
    try {
      await trial.signIn()
      if (account.name) return account.name
      // The name is a convenience: failing to find it must not stop the account being added.
      const found = await trial.findOwnerName(account.email).catch(() => undefined)
      return found ?? nameFromAddress(account.email)
    } catch (error) {
      throw new Error(describeError(error, { host: account.host, protocol: account.protocol, auth }))
    } finally {
      trial.close()
    }
  }

  private async explain<T>(accountId: number, work: () => Promise<T>): Promise<T> {
    try {
      return await work()
    } catch (error) {
      throw new Error(describeError(error, this.store.account(accountId)))
    }
  }
}
