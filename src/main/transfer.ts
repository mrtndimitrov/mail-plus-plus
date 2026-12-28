import { createCipheriv, createDecipheriv, randomBytes, scrypt } from 'node:crypto'
import { AI_METHODS, type Account, type Address, type AiKeys, type AiSettings, type Defaults, type ImportResult, MIN_PASSWORD, type Preferences, type RuleInput, type ServerSettings, type Tag } from '../shared/types.ts'
import type { Mail, PasswordVault } from './mail.ts'
import type { Services } from './services.ts'
import type { KnownContact, Store } from './store.ts'

const FORMAT = 'mail-settings'
const VERSION = 1
/** Makes every guess at the password take a good part of a second and 128 MB. */
const COST = { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 }

interface Portable {
  version: number
  defaults: Defaults
  ai: { settings: AiSettings; keys: AiKeys }
  tags: Omit<Tag, 'id'>[]
  accounts: (ServerSettings & {
    email: string
    auth: Account['auth']
    /** The password, or Google's permission to read the mail. */
    secret: string
    preferences: Preferences
    aiRules: boolean
    contacts: KnownContact[]
  })[]
  /** `account` is a place in the list above, or null for all. Tags go by keyword, as ids differ between computers. */
  rules: { account: number | null; rule: Omit<RuleInput, 'tags'>; tags: string[] }[]
  sharedContacts: Address[]
}

const keyFrom = (password: string, salt: Uint8Array): Promise<Buffer> =>
  new Promise((resolve, reject) => scrypt(password.normalize('NFKC'), salt, 32, COST, (error, key) => (error ? reject(error) : resolve(key))))

/** Encrypts the text with AES-256-GCM, which also shows any later change to it. */
export async function seal(text: string, password: string): Promise<string> {
  const [salt, iv] = [randomBytes(16), randomBytes(12)]
  const cipher = createCipheriv('aes-256-gcm', await keyFrom(password, salt), iv)
  const data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()])
  const [saltText, ivText, tag, dataText] = [salt, iv, cipher.getAuthTag(), data].map((b) => b.toString('base64'))
  return JSON.stringify({ format: FORMAT, version: VERSION, salt: saltText, iv: ivText, tag, data: dataText })
}

export async function unseal(file: string, password: string): Promise<string> {
  let sealed: Record<string, unknown> | null = null
  try {
    sealed = JSON.parse(file)
  } catch {
    // Not one of ours either.
  }
  if (sealed?.format !== FORMAT) throw new Error('This file has no exported mail settings.')
  if (sealed.version !== VERSION) throw new Error('This file was made by a newer version of the app. Update the app first.')
  const [salt, iv, tag, data] = ['salt', 'iv', 'tag', 'data'].map((name) => Buffer.from(String(sealed[name]), 'base64'))
  if (iv!.length !== 12 || tag!.length !== 16) throw new Error('This file is damaged.')
  const decipher = createDecipheriv('aes-256-gcm', await keyFrom(password, salt!), iv!, { authTagLength: 16 })
  decipher.setAuthTag(tag!)
  try {
    return Buffer.concat([decipher.update(data!), decipher.final()]).toString('utf8')
  } catch {
    throw new Error('The password is wrong, or the file is damaged.')
  }
}

const plural = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`

/** Takes accounts and settings to another computer, in a file only its password opens. */
export class Transfer {
  private store: Store
  private vault: PasswordVault
  private mail: Mail
  private services: Services

  constructor(store: Store, vault: PasswordVault, mail: Mail, services: Services) {
    this.store = store
    this.vault = vault
    this.mail = mail
    this.services = services
  }

  async export(password: string): Promise<string> {
    if (password.length < MIN_PASSWORD) throw new Error(`Choose a password with at least ${MIN_PASSWORD} characters.`)
    return seal(JSON.stringify(this.collect()), password)
  }

  private collect(): Portable {
    const accounts = this.store.accounts()
    const tags = this.store.tags()
    return {
      version: VERSION, defaults: this.store.defaults(), ai: { settings: this.services.settings(), keys: this.services.keys() },
      tags: tags.map(({ keyword, name, color }) => ({ keyword, name, color })),
      accounts: accounts.map(({ id, name, email, protocol, host, port, security, username, auth, outgoing, countUnread, own, aiRules }) => {
        let secret: string
        try {
          secret = this.vault.decrypt(this.store.secret(id))
        } catch {
          throw new Error(`The saved sign-in of ${email} can't be read. Sign in to it again in its settings first.`)
        }
        return { email, protocol, host, port, security, username, auth, secret, preferences: { name, outgoing, countUnread, ...own }, aiRules, contacts: this.store.knownContacts(id) }
      }),
      rules: this.store.allRules().map(({ accountId, rule: { tags: ids, ...rule } }) => ({
        account: accountId === null ? null : accounts.findIndex((a) => a.id === accountId),
        rule, tags: tags.filter((t) => ids.includes(t.id)).map((t) => t.keyword)
      })),
      sharedContacts: this.store.sharedContacts()
    }
  }

  /** Adds what is in the file to what is here. The same account, tag or rule isn't added twice. */
  async import(file: string, password: string): Promise<ImportResult> {
    const data = JSON.parse(await unseal(file, password)) as Portable
    let [added, updated, rules] = [0, 0, 0]
    // All or nothing.
    const ids = this.store.transaction(() => {
      const known = this.store.accounts()
      const ids = data.accounts.map(({ email, auth, secret, preferences, aiRules, contacts, protocol, host, port, security, username }) => {
        const input = { name: preferences.name, email, protocol, host, port, security, username }
        const same = known.find((a) => a.host === host && a.username.toLowerCase() === username.toLowerCase())
        const sealed = this.vault.encrypt(secret)
        if (same) {
          this.store.updateAccount(same.id, { ...input, password: '' }, sealed, auth)
          updated++
        } else added++
        const id = same?.id ?? this.store.addAccount(input, sealed, auth).id
        // Older files don't say.
        this.store.setPreferences(id, { ...preferences, countUnread: preferences.countUnread ?? true })
        this.store.setAiRules(id, aiRules)
        this.store.addContacts(id, contacts)
        return id
      })
      this.store.addSharedContacts(data.sharedContacts)
      this.store.setDefaults(data.defaults)
      this.services.change(data.ai)
      const tagIds = this.importTags(data.tags)

      const signature = (accountId: number | null, { id, enabled, shared, ...rule }: RuleInput) =>
        JSON.stringify([accountId, Object.entries(rule).sort(([a], [b]) => a.localeCompare(b))])
      const present = new Set(this.store.allRules().map(({ accountId, rule }) => signature(accountId, rule)))
      for (const { account, rule, tags } of data.rules) {
        const accountId = account === null ? null : ids[account]!
        const next = { ...rule, id: null, tags: tags.flatMap((k) => tagIds.get(k) ?? []).sort((a, b) => a - b) }
        if (present.has(signature(accountId, next))) continue
        this.store.saveRule(accountId, next)
        rules++
      }
      return ids
    })
    this.mail.restart(ids)
    return { summary: this.summary(added, updated, rules), notes: this.notes() }
  }

  /** Resolves keywords in the file to the tags here. Tags are the same by keyword, or else by name. */
  private importTags(incoming: Portable['tags']): Map<string, number> {
    const next: { id: number | null; keyword: string; name: string; color: string }[] = this.store.tags()
    const named = (name: string) => next.find((t) => t.name.toLowerCase() === name.toLowerCase())
    const keywords = new Map<string, string>()
    for (const { keyword, name, color } of incoming) {
      const same = next.find((t) => t.keyword === keyword)
      const match = same ?? named(name)
      if (!match) next.push({ id: null, keyword, name, color })
      else if (same) Object.assign(same, { color, name: named(name) ? same.name : name })
      if (same && same.name.toLowerCase() === name.toLowerCase()) same.name = name
      keywords.set(keyword, match?.keyword ?? keyword)
    }
    this.store.replaceTags(next)
    const ids = new Map(this.store.tags().map((t) => [t.keyword, t.id]))
    return new Map([...keywords].map(([from, to]) => [from, ids.get(to)!]))
  }

  private summary(added: number, updated: number, rules: number): string {
    const parts = [added && `${plural(added, 'account')} added`, updated && `${plural(updated, 'account')} updated`, rules && `${plural(rules, 'rule')} added`].filter(Boolean)
    return parts.length > 0 ? `${parts.join(', ')}. Your other settings were taken over too.` : 'Your settings were taken over.'
  }

  /** The sign-ins that can't travel in the file. */
  private notes(): string[] {
    const { settings, chatgpt, claudeSignedIn } = this.services.setup()
    const used = new Set([this.store.defaults().ai, ...this.store.accounts().map((a) => a.ai)])
    const [chatGpt, claude] = AI_METHODS
    return [
      used.has(chatGpt) && settings.chatgpt.auth === 'account' && !chatgpt.signedIn && 'Sign in with ChatGPT again under Settings. That sign-in works on one computer only.',
      used.has(claude) && settings.claude.auth === 'signin' && !claudeSignedIn && 'Sign in to Claude again under Settings. That sign-in stays on its computer.'
    ].filter((n) => n !== false)
  }
}
