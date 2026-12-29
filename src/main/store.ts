import { deserialize, serialize } from 'node:v8'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { messageIds } from './connection.ts'
import type {
  Account, AccountInput, Address, Attachment, Contact, Defaults, Draft, DraftSummary, Folder, MessageDetail, MessagePage, MessageQuery, MessageSummary, MoveTarget, OutgoingServer, Preferences, Rule, RuleEvent, RuleInput, Summary, Tag, TagInput, TagRule
} from '../shared/types.ts'

const SCHEMA = `
CREATE TABLE accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL, email TEXT NOT NULL,
  host TEXT NOT NULL, port INTEGER NOT NULL, security TEXT NOT NULL, username TEXT NOT NULL,
  password BLOB NOT NULL,
  color INTEGER NOT NULL
);
CREATE TABLE folders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  path TEXT NOT NULL, name TEXT NOT NULL, depth INTEGER NOT NULL,
  special_use TEXT, selectable INTEGER NOT NULL,
  position INTEGER NOT NULL,
  unread INTEGER NOT NULL DEFAULT 0,
  uid_validity TEXT,
  UNIQUE (account_id, path)
);
CREATE TABLE messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  folder_id INTEGER NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
  uid INTEGER NOT NULL,
  message_id TEXT, subject TEXT NOT NULL,
  from_name TEXT NOT NULL, from_address TEXT NOT NULL,
  to_json TEXT NOT NULL, cc_json TEXT NOT NULL,
  date INTEGER NOT NULL,
  seen INTEGER NOT NULL, flagged INTEGER NOT NULL, has_attachments INTEGER NOT NULL,
  search TEXT NOT NULL,
  body_loaded INTEGER NOT NULL DEFAULT 0,
  html TEXT, text TEXT, attachments_json TEXT,
  UNIQUE (folder_id, uid)
);
CREATE INDEX messages_by_date ON messages (folder_id, date DESC);
`

/** Each entry upgrades the database from the version equal to its index. Only ever append. */
const MIGRATIONS = [
  SCHEMA,
  "ALTER TABLE accounts ADD COLUMN auth TEXT NOT NULL DEFAULT 'password'",
  `ALTER TABLE accounts ADD COLUMN protocol TEXT NOT NULL DEFAULT 'imap';
   ALTER TABLE messages ADD COLUMN uidl TEXT`,
  `ALTER TABLE messages ADD COLUMN thread INTEGER;
   CREATE INDEX messages_by_thread ON messages (thread);
   CREATE TABLE thread_ids (
     account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
     message_id TEXT NOT NULL, thread INTEGER NOT NULL,
     PRIMARY KEY (account_id, message_id)
   ) WITHOUT ROWID;
   CREATE INDEX thread_ids_by_thread ON thread_ids (thread)`,
  `ALTER TABLE accounts ADD COLUMN show_images INTEGER NOT NULL DEFAULT 1;
   ALTER TABLE accounts ADD COLUMN check_seconds INTEGER NOT NULL DEFAULT 120`,
  'ALTER TABLE accounts ADD COLUMN show_images_in_junk INTEGER NOT NULL DEFAULT 0',
  // Accounts that never moved away from the defaults start following them.
  `CREATE TABLE defaults (
     show_images INTEGER NOT NULL DEFAULT 1, show_images_in_junk INTEGER NOT NULL DEFAULT 0, check_seconds INTEGER NOT NULL DEFAULT 120
   );
   INSERT INTO defaults DEFAULT VALUES;
   ALTER TABLE accounts ADD COLUMN own_show_images INTEGER;
   ALTER TABLE accounts ADD COLUMN own_show_images_in_junk INTEGER;
   ALTER TABLE accounts ADD COLUMN own_check_seconds INTEGER;
   UPDATE accounts SET own_show_images = NULLIF(show_images, 1), own_show_images_in_junk = NULLIF(show_images_in_junk, 0),
     own_check_seconds = NULLIF(check_seconds, 120);
   ALTER TABLE accounts DROP COLUMN show_images;
   ALTER TABLE accounts DROP COLUMN show_images_in_junk;
   ALTER TABLE accounts DROP COLUMN check_seconds`,
  // The first five have the keywords every mail program with tags uses for them.
  `CREATE TABLE tags (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     keyword TEXT NOT NULL UNIQUE, name TEXT NOT NULL, color TEXT NOT NULL, position INTEGER NOT NULL
   );
   INSERT INTO tags (keyword, name, color, position) VALUES
     ('$label1', 'Urgent', '#d92d20', 0), ('$label2', 'Work', '#f08c00', 1), ('$label3', 'Personal', '#1e8e3e', 2),
     ('$label4', 'To do', '#3b5bdb', 3), ('$label5', 'Later', '#8e44ad', 4);
   ALTER TABLE messages ADD COLUMN keywords TEXT NOT NULL DEFAULT '[]'`,
  // Tags the mail server doesn't store. Tied to the message's own id, so they survive a move or a renumbered folder.
  `CREATE TABLE local_tags (
     account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
     message TEXT NOT NULL, keyword TEXT NOT NULL,
     PRIMARY KEY (account_id, message, keyword)
   ) WITHOUT ROWID`,
  `ALTER TABLE accounts ADD COLUMN outgoing_json TEXT;
   ALTER TABLE messages ADD COLUMN reply_json TEXT`,
  'CREATE TABLE remembered (name TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID',
  // The dates are of the last message from and to them. Removed ones stay, so that their mail doesn't add them again.
  `CREATE TABLE contacts (
     account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
     address TEXT NOT NULL, name TEXT NOT NULL,
     received INTEGER NOT NULL DEFAULT 0, sent INTEGER NOT NULL DEFAULT 0,
     edited INTEGER NOT NULL DEFAULT 0, removed INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (account_id, address)
   ) WITHOUT ROWID;
   INSERT INTO contacts (account_id, address, name, received)
     SELECT f.account_id, lower(m.from_address), m.from_name, max(m.date) FROM messages m JOIN folders f ON f.id = m.folder_id
     WHERE m.from_address LIKE '%@%' AND coalesce(f.special_use, '') NOT IN ('\\Junk', '\\Trash', '\\Sent', '\\Drafts') GROUP BY 1, 2;
   INSERT INTO contacts (account_id, address, name, sent)
     SELECT f.account_id, lower(p.value ->> 'address'), coalesce(p.value ->> 'name', ''), max(m.date)
     FROM messages m JOIN folders f ON f.id = m.folder_id, json_each(m.to_json) p
     WHERE f.special_use = '\\Sent' AND p.value ->> 'address' LIKE '%@%' GROUP BY 1, 2
     ON CONFLICT DO UPDATE SET sent = excluded.sent`,
  // On every account's list. They don't depend on the account they came from, which can be removed.
  'CREATE TABLE shared_contacts (address TEXT PRIMARY KEY, name TEXT NOT NULL) WITHOUT ROWID',
  `ALTER TABLE accounts ADD COLUMN position INTEGER NOT NULL DEFAULT 0;
   UPDATE accounts SET position = id;
   CREATE TABLE drafts (
     id TEXT PRIMARY KEY,
     account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
     replaces INTEGER, recipients TEXT NOT NULL, subject TEXT NOT NULL, date INTEGER NOT NULL,
     message BLOB NOT NULL, files BLOB NOT NULL
   )`,
  // "ai" holds the settings of the services as JSON, and their keys and sign-ins encrypted.
  `ALTER TABLE defaults ADD COLUMN summaries TEXT NOT NULL DEFAULT 'chatgpt';
   ALTER TABLE accounts ADD COLUMN own_summaries TEXT;
   CREATE TABLE ai (name TEXT PRIMARY KEY, value BLOB NOT NULL) WITHOUT ROWID;
   CREATE TABLE summaries (
     message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
     text TEXT NOT NULL, model TEXT NOT NULL, note TEXT NOT NULL, plan INTEGER NOT NULL, date INTEGER NOT NULL,
     stamp TEXT NOT NULL
   )`,
  // Rules without an account count for all. The queue holds new inbox mail they haven't seen yet, and the log what they did.
  // "last_uid" is the highest one seen in a folder so far, which tells new mail from old.
  `ALTER TABLE folders ADD COLUMN last_uid INTEGER;
   ALTER TABLE accounts ADD COLUMN ai_rules INTEGER NOT NULL DEFAULT 0;
   CREATE TABLE rules (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     account_id INTEGER REFERENCES accounts(id) ON DELETE CASCADE,
     enabled INTEGER NOT NULL, rule_json TEXT NOT NULL
   );
   CREATE TABLE rule_queue (
     message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
     attempts INTEGER NOT NULL DEFAULT 0, queued INTEGER NOT NULL
   );
   CREATE TABLE rule_log (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
     message INTEGER NOT NULL, message_id TEXT, subject TEXT NOT NULL, from_name TEXT NOT NULL, from_address TEXT NOT NULL,
     rule_id INTEGER, rule TEXT NOT NULL, reason TEXT NOT NULL, tags_json TEXT NOT NULL,
     important INTEGER NOT NULL, read INTEGER NOT NULL, date INTEGER NOT NULL, undone INTEGER NOT NULL DEFAULT 0
   );
   CREATE INDEX rule_log_by_message ON rule_log (message)`,
  'ALTER TABLE rule_log ADD COLUMN moved_json TEXT',
  `ALTER TABLE rules ADD COLUMN position INTEGER NOT NULL DEFAULT 0;
   UPDATE rules SET position = id`,
  // Folders that no mail server has. Their messages exist only here, complete.
  `ALTER TABLE folders ADD COLUMN local INTEGER NOT NULL DEFAULT 0;
   CREATE TABLE local_mail (message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE, source BLOB NOT NULL)`,
  'ALTER TABLE accounts ADD COLUMN count_unread INTEGER NOT NULL DEFAULT 1'
]

export interface FolderInput {
  path: string
  name: string
  depth: number
  specialUse: string | null
  selectable: boolean
  /** Null when the server doesn't know, which keeps the local count. */
  unread: number | null
}

/** What a mail server remembers about a message. */
export interface Marks {
  seen: boolean
  flagged: boolean
  /** In lower case, as servers ignore it. */
  keywords: string[]
}

export interface MessageInput extends Marks {
  /** The IMAP UID. For POP3, a number made up locally. */
  uid: number
  /** The server's id for a POP3 message. */
  uidl?: string
  messageId: string | null
  /** Ids of the messages this one replies to. */
  references: string[]
  subject: string
  from: Address
  to: Address[]
  cc: Address[]
  date: number
  hasAttachments: boolean
}

export interface MessageBody {
  html: string | null
  text: string
  attachments: Attachment[]
  reply: ReplyHeaders
}

/** Headers that only matter when answering. */
export interface ReplyHeaders {
  replyTo: Address[]
  references: string[]
}

/** A mark the person can put on a message. Also the name of its column. */
export type Flag = 'seen' | 'flagged'

/** `stamp` stands for everything it was made from. */
export interface KeptSummary extends Omit<Summary, 'outdated'> {
  stamp: string
}

/** A contact as it is stored: the dates are of the last mail from and to them, and the marks 0 or 1. */
export interface KnownContact extends Address {
  received: number
  sent: number
  edited: number
  removed: number
}

export interface MessageLocation {
  id: number
  accountId: number
  folderId: number
  /** Whether the folder exists only on this computer. */
  local: boolean
  path: string
  /** The numbering of the folder that `uid` belongs to. */
  uidValidity: string | null
  uid: number
  uidl: string | null
}

/** How many actions of rules are remembered. */
const LOGGED = 500

/** What `local_tags` calls a message `m`: a few have no id of their own. */
const LOCAL_NAME = "coalesce(m.message_id, m.folder_id || ':' || m.uid)"

export const ACCOUNT_COLORS = 6

/** Senders nobody can answer. */
const AUTOMATIC = /no[-_.]?reply|not[-_.]?reply|^(mailer-daemon|postmaster|bounces?)\b/

type Row = Record<string, any>

const toDefaults = (r: Row): Defaults => ({
  showImages: !!r.show_images, showImagesInJunk: !!r.show_images_in_junk, checkSeconds: r.check_seconds,
  ai: r.summaries
})

const toChoice = (value: number | null) => value === null ? null : !!value
const fromChoice = (choice: boolean | null) => choice === null ? null : +choice

/** Expects a row of `accounts` joined with `defaults`. */
const toAccount = (r: Row): Account => ({
  id: r.id, name: r.name, email: r.email, protocol: r.protocol, host: r.host, port: r.port,
  security: r.security, username: r.username, auth: r.auth, color: r.color, aiRules: !!r.ai_rules,
  showImages: !!(r.own_show_images ?? r.show_images),
  showImagesInJunk: !!(r.own_show_images_in_junk ?? r.show_images_in_junk),
  checkSeconds: r.own_check_seconds ?? r.check_seconds,
  ai: r.own_summaries ?? r.summaries,
  outgoing: r.outgoing_json && JSON.parse(r.outgoing_json), countUnread: !!r.count_unread,
  own: {
    showImages: toChoice(r.own_show_images), showImagesInJunk: toChoice(r.own_show_images_in_junk), checkSeconds: r.own_check_seconds,
    ai: r.own_summaries
  }
})

const toFolder = (r: Row): Folder => ({
  id: r.id, accountId: r.account_id, path: r.path, name: r.name, depth: r.depth,
  specialUse: r.special_use, selectable: !!r.selectable, unread: r.unread, local: !!r.local
})

const toSummary = (r: Row): MessageSummary => ({
  id: r.id, accountId: r.account_id, folderId: r.folder_id, thread: r.thread ?? -r.id, subject: r.subject,
  from: { name: r.from_name, address: r.from_address }, date: r.date,
  seen: !!r.seen, flagged: !!r.flagged, keywords: JSON.parse(r.keywords), hasAttachments: !!r.has_attachments
})

/** Local cache of accounts, folders and messages. Knows nothing about Electron or mail servers. */
export class Store {
  private db: DatabaseSync
  /** Folder and Message-ID of mail that is being moved to an inbox by hand. */
  private returning = new Set<string>()

  constructor(file: string) {
    this.db = new DatabaseSync(file)
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;')
    const { user_version } = this.get('PRAGMA user_version')!
    for (let version = user_version; version < MIGRATIONS.length; version++) {
      this.transaction(() => this.db.exec(`${MIGRATIONS[version]}; PRAGMA user_version = ${version + 1};`))
    }
  }

  close(): void {
    this.db.close()
  }

  private get(sql: string, ...params: SQLInputValue[]): Row | undefined {
    return this.db.prepare(sql).get(...params) as Row | undefined
  }

  private all(sql: string, ...params: SQLInputValue[]): Row[] {
    return this.db.prepare(sql).all(...params) as Row[]
  }

  private run(sql: string, ...params: SQLInputValue[]): number {
    return Number(this.db.prepare(sql).run(...params).lastInsertRowid)
  }

  private inTransaction = false

  /** Does all of it or nothing. Inside another one, it becomes part of that. */
  transaction<T>(work: () => T): T {
    if (this.inTransaction) return work()
    this.db.exec('BEGIN')
    this.inTransaction = true
    try {
      const result = work()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    } finally {
      this.inTransaction = false
    }
  }

  // Accounts

  defaults(): Defaults {
    return toDefaults(this.get('SELECT * FROM defaults')!)
  }

  setDefaults({ showImages, showImagesInJunk, checkSeconds, ai }: Defaults): void {
    this.run('UPDATE defaults SET show_images = ?, show_images_in_junk = ?, check_seconds = ?, summaries = ?', +showImages, +showImagesInJunk, checkSeconds, ai)
  }

  accounts(): Account[] {
    return this.all('SELECT * FROM accounts, defaults ORDER BY position, id').map(toAccount)
  }

  account(id: number): Account | undefined {
    const row = this.get('SELECT * FROM accounts, defaults WHERE id = ?', id)
    return row && toAccount(row)
  }

  /** The encrypted password or Google refresh token, exactly as it was stored. */
  secret(id: number): Uint8Array {
    return this.get('SELECT password FROM accounts WHERE id = ?', id)!.password
  }

  addAccount(input: Omit<AccountInput, 'password'>, secret: Uint8Array, auth: Account['auth'] = 'password'): Account {
    const used = new Set(this.accounts().map((a) => a.color))
    const free = Array.from({ length: ACCOUNT_COLORS }, (_, i) => i).find((c) => !used.has(c))
    const id = this.run(
      `INSERT INTO accounts (name, email, protocol, host, port, security, username, password, color, auth, position)
       VALUES (?,?,?,?,?,?,?,?,?,?,(SELECT coalesce(max(position), 0) + 1 FROM accounts))`,
      input.name, input.email, input.protocol, input.host, input.port, input.security, input.username, secret,
      free ?? used.size % ACCOUNT_COLORS, auth
    )
    return this.account(id)!
  }

  updateAccount(id: number, input: AccountInput, password: Uint8Array, auth?: Account['auth']): void {
    this.transaction(() => {
      const old = this.account(id)!
      this.run(
        'UPDATE accounts SET name=?, email=?, protocol=?, host=?, port=?, security=?, username=?, password=?, auth=? WHERE id=?',
        input.name, input.email, input.protocol, input.host, input.port, input.security, input.username, password, auth ?? old.auth, id
      )
      // A different mailbox: nothing cached applies to it. Mail that is only here has no other copy, so it stays.
      if (old.protocol !== input.protocol || old.host !== input.host || old.username !== input.username) {
        this.run('DELETE FROM folders WHERE account_id = ? AND local = 0', id)
        this.run('UPDATE accounts SET outgoing_json = NULL WHERE id = ?', id)
      }
    })
  }

  setSecret(id: number, secret: Uint8Array): void {
    this.run('UPDATE accounts SET password = ? WHERE id = ?', secret, id)
  }

  setOutgoing(id: number, server: OutgoingServer | null): void {
    this.run('UPDATE accounts SET outgoing_json = ? WHERE id = ?', server && JSON.stringify(server), id)
  }

  setPreferences(id: number, { name, outgoing, countUnread, showImages, showImagesInJunk, checkSeconds, ai }: Preferences): void {
    this.run(
      'UPDATE accounts SET name = ?, own_show_images = ?, own_show_images_in_junk = ?, own_check_seconds = ?, own_summaries = ?, outgoing_json = ?, count_unread = ? WHERE id = ?',
      name, fromChoice(showImages), fromChoice(showImagesInJunk), checkSeconds, ai, outgoing && JSON.stringify(outgoing), +countUnread, id
    )
  }

  removeAccount(id: number): void {
    this.run('DELETE FROM accounts WHERE id = ?', id)
  }

  orderAccounts(ids: number[]): void {
    this.transaction(() => ids.forEach((id, i) => this.run('UPDATE accounts SET position = ? WHERE id = ?', i + 1, id)))
  }

  // Summaries

  aiValue(name: string): Uint8Array | null {
    return this.get('SELECT value FROM ai WHERE name = ?', name)?.value ?? null
  }

  setAiValue(name: string, value: Uint8Array | null): void {
    if (value) this.run('INSERT INTO ai (name, value) VALUES (?, ?) ON CONFLICT DO UPDATE SET value = excluded.value', name, value)
    else this.run('DELETE FROM ai WHERE name = ?', name)
  }

  summary(messageId: number): KeptSummary | undefined {
    const r = this.get('SELECT text, model, note, plan, date, stamp FROM summaries WHERE message_id = ?', messageId)
    return r && { text: r.text, model: r.model, note: r.note, plan: !!r.plan, date: r.date, stamp: r.stamp }
  }

  /** Does nothing when the message is gone by now. */
  saveSummary(messageId: number, { text, model, note, plan, date, stamp }: KeptSummary): void {
    this.run(
      `INSERT OR REPLACE INTO summaries (message_id, text, model, note, plan, date, stamp)
       SELECT id, ?, ?, ?, ?, ?, ? FROM messages WHERE id = ?`, text, model, note, +plan, date, stamp, messageId)
  }

  // Rules

  private toRule = (r: Row): Rule => {
    const known = new Set(this.tags().map((t) => t.id))
    // Older rules had one set of words, and later a place to look for them.
    const { wordsIn, ...rule } = JSON.parse(r.rule_json) as Omit<RuleInput, 'id' | 'shared' | 'enabled'> & { wordsIn?: string }
    const placed = wordsIn === 'subject' || wordsIn === 'text'
    return { ...rule, move: rule.move ?? null, words: placed ? '' : rule.words,
      subjectWords: rule.subjectWords ?? (wordsIn === 'subject' ? rule.words : ''), textWords: rule.textWords ?? (wordsIn === 'text' ? rule.words : ''),
      id: r.id, shared: r.account_id === null, enabled: !!r.enabled, tags: rule.tags.filter((id) => known.has(id)) }
  }

  /** Those of the account and those for all. */
  rules(accountId: number): Rule[] {
    return this.all('SELECT * FROM rules WHERE account_id = ? OR account_id IS NULL ORDER BY position, id', accountId).map(this.toRule)
  }

  /** Of every account, and with null those for all. */
  allRules(): { accountId: number | null; rule: Rule }[] {
    return this.all('SELECT * FROM rules ORDER BY position, id').map((r) => ({ accountId: r.account_id, rule: this.toRule(r) }))
  }

  rule(id: number): Rule | undefined {
    const row = this.get('SELECT * FROM rules WHERE id = ?', id)
    return row && this.toRule(row)
  }

  saveRule(accountId: number | null, { id, enabled, text, about, from, words, subjectWords, textWords, tags, important, read, move }: RuleInput): void {
    const json = JSON.stringify({ text, about, from, words, subjectWords, textWords, tags, important, read, move })
    if (id === null) this.run('INSERT INTO rules (account_id, enabled, rule_json, position) VALUES (?,?,?,(SELECT coalesce(max(position), 0) + 1 FROM rules))', accountId, +enabled, json)
    else this.run('UPDATE rules SET account_id = ?, enabled = ?, rule_json = ? WHERE id = ?', accountId, +enabled, json, id)
  }

  /** They share out the places they had, so rules of other accounts keep theirs. */
  orderRules(ids: number[]): void {
    this.transaction(() => {
      const places = this.all('SELECT position FROM rules WHERE id IN (SELECT value FROM json_each(?)) ORDER BY position', JSON.stringify(ids))
      places.forEach((p, i) => this.run('UPDATE rules SET position = ? WHERE id = ?', p.position, ids[i]!))
    })
  }

  removeRule(id: number): void {
    this.run('DELETE FROM rules WHERE id = ?', id)
  }

  setAiRules(accountId: number, on: boolean): void {
    this.run('UPDATE accounts SET ai_rules = ? WHERE id = ?', +on, accountId)
  }

  /** Accounts with mail for their rules. `fresh` when some of it hasn't been tried yet. */
  ruleQueues(): { accountId: number; fresh: boolean }[] {
    return this.all(
      `SELECT f.account_id, min(q.attempts) AS attempts FROM rule_queue q JOIN messages m ON m.id = q.message_id
       JOIN folders f ON f.id = m.folder_id GROUP BY 1`).map((r) => ({ accountId: r.account_id, fresh: r.attempts === 0 }))
  }

  /** What failed before comes last, so one bad message can't hold up the others. */
  nextForRules(accountId: number): { id: number; queued: number } | undefined {
    return this.get(
      `SELECT m.id, q.queued FROM rule_queue q JOIN messages m ON m.id = q.message_id JOIN folders f ON f.id = m.folder_id
       WHERE f.account_id = ? ORDER BY q.attempts, m.id LIMIT 1`, accountId) as { id: number; queued: number } | undefined
  }

  /** After a failure, everything waits, and the message that failed goes to the end. */
  postponeRules(accountId: number, failed: number): void {
    this.run(
      `UPDATE rule_queue SET attempts = attempts + iif(message_id = ?, 2, 1) WHERE message_id IN
       (SELECT m.id FROM messages m JOIN folders f ON f.id = m.folder_id WHERE f.account_id = ?)`, failed, accountId)
  }

  doneWithRules(messageId: number): void {
    this.run('DELETE FROM rule_queue WHERE message_id = ?', messageId)
  }

  /**
   * By rule, the event of what it did. Null when that is over: it was undone, or the message left the inbox since and was
   * brought back. A second copy that arrived meanwhile is not such a message.
   */
  rulesAppliedTo(messageId: number): Map<number, number | null> {
    return new Map(this.all(
      `SELECT l.rule_id, iif(l.message = m.id AND NOT l.undone, l.id, NULL) AS event
       FROM messages m JOIN folders f ON f.id = m.folder_id JOIN rule_log l ON l.account_id = f.account_id
       LEFT JOIN rule_queue q ON q.message_id = m.id
       WHERE m.id = ? AND l.rule_id IS NOT NULL AND (l.message = m.id OR (l.message_id = m.message_id AND l.date < q.queued
         AND NOT EXISTS (SELECT 1 FROM messages o WHERE o.id = l.message)))
       ORDER BY l.message = m.id`, messageId).map((r) => [r.rule_id, r.event]))
  }

  /** The rules won't look at these messages when they show up in that inbox. */
  keepFromRules(ids: number[], inboxId: number): void {
    for (const r of this.all('SELECT message_id FROM messages WHERE message_id IS NOT NULL AND id IN (SELECT value FROM json_each(?))', JSON.stringify(ids))) {
      this.returning.add(`${inboxId} ${r.message_id}`)
    }
  }

  logRule(messageId: number, { ruleId, rule, reason, tags, important, read }: Pick<RuleEvent, 'rule' | 'reason' | 'tags' | 'important' | 'read'> & { ruleId: number | null }): number {
    const id = this.run(
      `INSERT INTO rule_log (account_id, message, message_id, subject, from_name, from_address, rule_id, rule, reason, tags_json, important, read, date)
       SELECT f.account_id, m.id, m.message_id, m.subject, m.from_name, m.from_address, ?, ?, ?, ?, ?, ?, ?
       FROM messages m JOIN folders f ON f.id = m.folder_id WHERE m.id = ?`,
      ruleId, rule, reason, JSON.stringify(tags), +important, +read, Date.now(), messageId)
    this.run('DELETE FROM rule_log WHERE id <= (SELECT max(id) FROM rule_log) - ?', LOGGED)
    return id
  }

  setRuleMoved(eventId: number, to: MoveTarget): void {
    this.run('UPDATE rule_log SET moved_json = ? WHERE id = ?', JSON.stringify(to), eventId)
  }

  private toEvent = (r: Row): RuleEvent => ({
    id: r.id, accountId: r.account_id, date: r.date, subject: r.subject, from: { name: r.from_name, address: r.from_address }, rule: r.rule, reason: r.reason,
    tags: JSON.parse(r.tags_json), important: !!r.important, read: !!r.read, moved: r.moved_json ? JSON.parse(r.moved_json) : null, undone: !!r.undone
  })

  ruleEvents(accountId: number): RuleEvent[] {
    return this.all('SELECT * FROM rule_log WHERE account_id = ? ORDER BY id DESC LIMIT 100', accountId).map(this.toEvent)
  }

  ruleEvent(id: number): RuleEvent | undefined {
    const row = this.get('SELECT * FROM rule_log WHERE id = ?', id)
    return row && this.toEvent(row)
  }

  /** Which rule put each tag on a message, with its place in the list. */
  tagRules(messageId: number): TagRule[] {
    const accountId = this.summaryOf(messageId)?.accountId
    if (accountId === undefined) return []
    const rules = this.rules(accountId)
    const events = this.all(
      `SELECT l.rule_id, l.rule, l.reason, l.tags_json FROM rule_log l JOIN messages m ON m.id = ?
       WHERE l.account_id = ? AND (l.message = m.id OR l.message_id = m.message_id) AND NOT l.undone ORDER BY l.id`, messageId, accountId)
    // The last one counts, as the tag may have been taken off in between.
    return [...new Map(events.flatMap((e) => (JSON.parse(e.tags_json) as number[]).map((tagId): [number, TagRule] =>
      [tagId, { tagId, number: rules.findIndex((r) => r.id === e.rule_id) + 1 || null, rule: e.rule, reason: e.reason }]))).values()]
  }

  /** Also finds a message that was moved since, by its own id. Prefers the copy in the given folder. */
  messageOfEvent(eventId: number, folderId = 0): number | null {
    return this.get(
      `SELECT m.id FROM rule_log l JOIN folders f ON f.account_id = l.account_id JOIN messages m ON m.folder_id = f.id
       WHERE l.id = ? AND (m.id = l.message OR m.message_id = l.message_id) ORDER BY m.id = l.message DESC, m.folder_id = ? DESC, m.id DESC LIMIT 1`, eventId, folderId)?.id ?? null
  }

  setRuleUndone(eventId: number): void {
    this.run('UPDATE rule_log SET undone = 1 WHERE id = ?', eventId)
  }

  // Drafts kept on this computer

  drafts(): DraftSummary[] {
    return this.all('SELECT id, account_id, recipients, subject, date FROM drafts ORDER BY date DESC')
      .map((r) => ({ id: r.id, accountId: r.account_id, to: r.recipients, subject: r.subject, date: r.date }))
  }

  draft(id: string): Draft | undefined {
    const r = this.get('SELECT replaces, message, files FROM drafts WHERE id = ?', id)
    return r && { id, replaces: r.replaces, message: { ...deserialize(r.message), attachments: deserialize(r.files) } }
  }

  /** Without `files`, the attachments stay as they were. */
  keepDraft({ id, replaces, message: { attachments, ...message } }: Draft, files: boolean): void {
    this.run(
      `INSERT INTO drafts (id, account_id, replaces, recipients, subject, date, message, files) VALUES (?,?,?,?,?,?,?,?)
       ON CONFLICT DO UPDATE SET account_id = excluded.account_id, replaces = excluded.replaces, recipients = excluded.recipients,
         subject = excluded.subject, date = excluded.date, message = excluded.message${files ? ', files = excluded.files' : ''}`,
      id, message.accountId, replaces, message.to.replace(/[,;\s]+$/, ''), message.subject, Date.now(), serialize(message), serialize(attachments))
  }

  deleteDraft(id: string): void {
    this.run('DELETE FROM drafts WHERE id = ?', id)
  }

  // How the window was left

  remembered(): Record<string, string> {
    return Object.fromEntries(this.all('SELECT name, value FROM remembered').map((r) => [r.name, r.value]))
  }

  remember(name: string, value: string): void {
    this.run('INSERT INTO remembered VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value', name, value)
  }

  // Contacts

  /** Notes that a message went to or came from these people. Their latest mail decides the name, unless it was edited. */
  private meet(accountId: number, people: Address[], how: 'sent' | 'received', date: number): void {
    for (const { name, address } of people) {
      if (!address.includes('@')) continue
      this.run(
        `INSERT INTO contacts (account_id, address, name, ${how}) VALUES (?,?,?,?) ON CONFLICT DO UPDATE SET
           name = CASE WHEN name = '' OR (NOT edited AND excluded.name <> '' AND ${how === 'received' ? 'excluded.received >= received' : '0'})
             THEN excluded.name ELSE name END,
           ${how} = max(${how}, excluded.${how})`, accountId, address.toLowerCase(), name, date)
    }
  }

  /** Those you wrote to first, then the latest. */
  contacts(accountId: number): Contact[] {
    const own = this.account(accountId)?.email.toLowerCase()
    // A shared contact counts as written to when any account did.
    return this.all(
      `SELECT * FROM (SELECT address, name, sent, received, edited, 0 AS shared FROM contacts
         WHERE account_id = ? AND NOT removed AND address NOT IN (SELECT address FROM shared_contacts)
       UNION ALL
       SELECT s.address, s.name, coalesce(max(c.sent), 0), coalesce(max(c.received), 0), 1, 1 FROM shared_contacts s
         LEFT JOIN contacts c ON c.address = s.address AND c.account_id IN (SELECT id FROM accounts) GROUP BY s.address)
       ORDER BY sent > 0 DESC, max(sent, received) DESC, address`, accountId
    ).filter((r) => r.address !== own && (r.sent || r.edited || !AUTOMATIC.test(r.address)))
      .map((r) => ({ name: r.name, address: r.address, shared: !!r.shared }))
  }

  /** Writing to someone also brings back a removed contact. */
  wroteTo(accountId: number, people: Address[], date: number): void {
    this.transaction(() => {
      this.meet(accountId, people, 'sent', date)
      this.run('UPDATE contacts SET removed = 0 WHERE account_id = ? AND address IN (SELECT value FROM json_each(?))',
        accountId, JSON.stringify(people.map((p) => p.address.toLowerCase())))
    })
  }

  private isShared(address: string): boolean {
    return this.all('SELECT 1 FROM shared_contacts WHERE address = ?', address).length > 0
  }

  saveContact(accountId: number, { name, address }: Address, before: string | null): void {
    this.transaction(() => {
      const shared = this.isShared(before ?? address)
      if (before !== null && before !== address) this.removeContact(accountId, before)
      this.run(
        `INSERT INTO contacts (account_id, address, name, edited) VALUES (?,?,?,1)
         ON CONFLICT DO UPDATE SET name = excluded.name, edited = 1, removed = 0`, accountId, address, name)
      if (shared) this.run('INSERT OR REPLACE INTO shared_contacts VALUES (?, ?)', address, name)
    })
  }

  shareContact(accountId: number, { name, address }: Address, shared: boolean): void {
    // It stays on this account's list either way, under the same name.
    this.saveContact(accountId, { name, address }, address)
    if (shared) this.run('INSERT OR REPLACE INTO shared_contacts VALUES (?, ?)', address, name)
    else this.run('DELETE FROM shared_contacts WHERE address = ?', address)
  }

  removeContact(accountId: number, address: string): void {
    if (this.isShared(address)) {
      this.run('DELETE FROM shared_contacts WHERE address = ?', address)
      this.run(`INSERT INTO contacts (account_id, address, name, removed) SELECT id, ?, '', 1 FROM accounts WHERE true
        ON CONFLICT DO UPDATE SET removed = 1, edited = 0`, address)
      return
    }
    this.run('UPDATE contacts SET removed = 1, edited = 0 WHERE account_id = ? AND address = ?', accountId, address)
  }

  /** All that is kept about an account's contacts, also those removed. */
  knownContacts(accountId: number): KnownContact[] {
    return this.all('SELECT address, name, received, sent, edited, removed FROM contacts WHERE account_id = ?', accountId) as KnownContact[]
  }

  /** Names the person edited win over those from mail. */
  addContacts(accountId: number, contacts: KnownContact[]): void {
    for (const { address, name, received, sent, edited, removed } of contacts) {
      this.run(
        `INSERT INTO contacts (account_id, address, name, received, sent, edited, removed) VALUES (?,?,?,?,?,?,?) ON CONFLICT DO UPDATE SET
           name = iif(excluded.edited OR name = '', excluded.name, name), removed = iif(excluded.edited, 0, removed), edited = max(edited, excluded.edited),
           received = max(received, excluded.received), sent = max(sent, excluded.sent)`, accountId, address, name, received, sent, edited, removed)
    }
  }

  sharedContacts(): Address[] {
    return this.all('SELECT address, name FROM shared_contacts') as Address[]
  }

  addSharedContacts(contacts: Address[]): void {
    for (const { address, name } of contacts) this.run('INSERT OR REPLACE INTO shared_contacts VALUES (?, ?)', address, name)
  }

  // Tags

  tags(): Tag[] {
    return this.all('SELECT id, keyword, name, color FROM tags ORDER BY position') as Tag[]
  }

  /** Makes the tags match the given list, in that order. */
  replaceTags(tags: (TagInput & { keyword: string })[]): void {
    this.transaction(() => {
      this.run('DELETE FROM tags WHERE id NOT IN (SELECT value FROM json_each(?))', JSON.stringify(tags.flatMap((t) => t.id ?? [])))
      for (const [position, t] of tags.entries()) {
        if (t.id === null) this.run('INSERT INTO tags (keyword, name, color, position) VALUES (?,?,?,?)', t.keyword, t.name, t.color, position)
        else this.run('UPDATE tags SET name = ?, color = ?, position = ? WHERE id = ?', t.name, t.color, position, t.id)
      }
    })
  }

  // Folders

  folders(): Folder[] {
    return this.all('SELECT * FROM folders ORDER BY account_id, position').map(toFolder)
  }

  folder(id: number): Folder | undefined {
    const row = this.get('SELECT * FROM folders WHERE id = ?', id)
    return row && toFolder(row)
  }

  inbox(accountId: number): Folder | undefined {
    const row = this.get("SELECT * FROM folders WHERE account_id = ? AND special_use = '\\Inbox'", accountId)
    return row && toFolder(row)
  }

  /** Makes the cached folder list match the given one, in that order, dropping folders that are gone. */
  replaceFolders(accountId: number, folders: FolderInput[]): void {
    this.transaction(() => {
      const keep = new Set(folders.map((f) => f.path))
      const unread = new Map<string, number>()
      for (const row of this.all('SELECT id, path, unread FROM folders WHERE account_id = ? AND local = 0', accountId)) {
        unread.set(row.path, row.unread)
        if (!keep.has(row.path)) this.run('DELETE FROM folders WHERE id = ?', row.id)
      }
      for (const [position, f] of folders.entries()) {
        this.run(
          `INSERT INTO folders (account_id, path, name, depth, special_use, selectable, unread, position) VALUES (?,?,?,?,?,?,?,?)
           ON CONFLICT (account_id, path) DO UPDATE SET name=excluded.name, depth=excluded.depth,
             special_use=excluded.special_use, selectable=excluded.selectable, unread=excluded.unread,
             position=excluded.position`,
          accountId, f.path, f.name, f.depth, f.specialUse, +f.selectable, f.unread ?? unread.get(f.path) ?? 0, position
        )
      }
    })
  }

  /** The account's folder for sent mail on this computer, made when it is first needed. It is listed last. */
  localSent(accountId: number): Folder {
    this.run(`INSERT OR IGNORE INTO folders (account_id, path, name, depth, special_use, selectable, position, local)
      VALUES (?, 'local:Sent', 'Sent', 0, '\\Sent', 1, 1000000, 1)`, accountId)
    return toFolder(this.get('SELECT * FROM folders WHERE account_id = ? AND local = 1', accountId)!)
  }

  /** Adds a message to a local folder, which numbers it. */
  addLocal(folderId: number, message: MessageInput, source: Uint8Array): void {
    this.transaction(() => {
      const uid = (this.uids(folderId).at(-1) ?? 0) + 1
      this.saveMessages(folderId, [{ ...message, uid }])
      this.run('INSERT INTO local_mail (message_id, source) SELECT id, ? FROM messages WHERE folder_id = ? AND uid = ?', source, folderId, uid)
    })
  }

  localSource(messageId: number): Buffer | undefined {
    const row = this.get('SELECT source FROM local_mail WHERE message_id = ?', messageId)
    return row && Buffer.from(row.source)
  }

  /** Unread messages in the inboxes of all accounts that count towards the total. */
  inboxUnread(): number {
    return this.get("SELECT coalesce(sum(unread), 0) AS unread FROM folders f JOIN accounts a ON a.id = f.account_id WHERE special_use = '\\Inbox' AND a.count_unread = 1")!.unread
  }

  setUnread(folderId: number, unread: number): void {
    this.run('UPDATE folders SET unread = ? WHERE id = ?', unread, folderId)
  }

  /** For servers that keep no read marks: counts what is cached instead. */
  recountUnread(folderId: number): void {
    this.run('UPDATE folders SET unread = (SELECT count(*) FROM messages WHERE folder_id = folders.id AND seen = 0) WHERE id = ?', folderId)
  }

  /** Cached UIDs are only valid for one UIDVALIDITY; a new value empties the folder. */
  checkUidValidity(folderId: number, uidValidity: string): void {
    const current = this.get('SELECT uid_validity FROM folders WHERE id = ?', folderId)?.uid_validity
    if (current === uidValidity) return
    this.transaction(() => {
      this.run('DELETE FROM messages WHERE folder_id = ?', folderId)
      this.run('UPDATE folders SET uid_validity = ?, last_uid = NULL WHERE id = ?', uidValidity, folderId)
    })
  }

  // Messages

  /** Null until the folder was synced once. */
  lastUid(folderId: number): number | null {
    return this.get('SELECT last_uid FROM folders WHERE id = ?', folderId)?.last_uid ?? null
  }

  setLastUid(folderId: number, uid: number): void {
    this.run('UPDATE folders SET last_uid = ? WHERE id = ?', uid, folderId)
  }

  uids(folderId: number): number[] {
    return this.all('SELECT uid FROM messages WHERE folder_id = ? ORDER BY uid', folderId).map((r) => r.uid)
  }

  /** The server's id of each cached POP3 message, with its local uid. */
  uidls(folderId: number): Map<string, number> {
    return new Map(this.all('SELECT uidl, uid FROM messages WHERE folder_id = ? AND uidl IS NOT NULL', folderId).map((r) => [r.uidl, r.uid]))
  }

  /** Messages not assigned to a conversation yet. Saving them again does that. */
  unlinked(folderId: number): number[] {
    return this.all('SELECT uid FROM messages WHERE folder_id = ? AND thread IS NULL ORDER BY uid', folderId).map((r) => r.uid)
  }

  /**
   * Puts a message in the conversation that knows any of its ids, or starts one. Remembers every id it
   * mentions, so replies find each other even when the message they answer isn't here. Runs in a transaction.
   */
  private link(messageId: number, accountId: number, ids: string[]): void {
    const known = this.all(
      'SELECT DISTINCT thread FROM thread_ids WHERE account_id = ? AND message_id IN (SELECT value FROM json_each(?))',
      accountId, JSON.stringify(ids)).map((r) => r.thread as number)
    // Named after its lowest message id, which no other conversation can have.
    const thread = Math.min(messageId, ...known)
    for (const other of known.filter((t) => t !== thread)) {
      this.run('UPDATE messages SET thread = ? WHERE thread = ?', thread, other)
      this.run('UPDATE thread_ids SET thread = ? WHERE thread = ?', thread, other)
    }
    this.run('UPDATE messages SET thread = ? WHERE id = ?', thread, messageId)
    for (const id of ids) this.run('INSERT OR IGNORE INTO thread_ids VALUES (?,?,?)', accountId, id, thread)
  }

  /** `arrived` has the uids of new mail. In an inbox, that is left for the rules to look at. */
  saveMessages(folderId: number, messages: MessageInput[], arrived: Set<number> = new Set()): void {
    this.transaction(() => {
      const { accountId, specialUse } = this.folder(folderId) ?? {}
      for (const m of messages) {
        // SQLite only folds ASCII case, so searchable text is lowercased here for Cyrillic and others.
        const search = `${m.subject}\n${m.from.name}\n${m.from.address}`.toLowerCase()
        this.run(
          `INSERT INTO messages (folder_id, uid, uidl, message_id, subject, from_name, from_address, to_json, cc_json,
             date, seen, flagged, keywords, has_attachments, search) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT (folder_id, uid) DO UPDATE SET
             -- A POP3 server doesn't know what was marked.
             seen=CASE WHEN excluded.uidl IS NULL THEN excluded.seen ELSE seen END,
             flagged=CASE WHEN excluded.uidl IS NULL THEN excluded.flagged ELSE flagged END,
             keywords=CASE WHEN excluded.uidl IS NULL THEN excluded.keywords ELSE keywords END`,
          folderId, m.uid, m.uidl ?? null, m.messageId, m.subject, m.from.name, m.from.address,
          JSON.stringify(m.to), JSON.stringify(m.cc), m.date, +m.seen, +m.flagged, JSON.stringify(m.keywords), +m.hasAttachments, search
        )
        const row = this.get('SELECT id FROM messages WHERE folder_id = ? AND uid = ? AND thread IS NULL', folderId, m.uid)
        if (row) this.link(row.id, accountId!, [...messageIds(m.messageId ?? ''), ...m.references])
        if (specialUse === '\\Inbox' && arrived.has(m.uid) && !this.returning.delete(`${folderId} ${m.messageId}`)) {
          this.run('INSERT OR IGNORE INTO rule_queue (message_id, queued) SELECT id, ? FROM messages WHERE folder_id = ? AND uid = ?', Date.now(), folderId, m.uid)
        }
        if (!accountId || ['\\Junk', '\\Trash', '\\Drafts'].includes(specialUse ?? '')) continue
        if (specialUse === '\\Sent') this.meet(accountId, [...m.to, ...m.cc], 'sent', m.date)
        else this.meet(accountId, [m.from], 'received', m.date)
      }
      this.addLocalTags(folderId)
    })
  }

  updateFlags(folderId: number, flags: Map<number, Marks>): void {
    this.transaction(() => {
      for (const [uid, f] of flags) {
        this.run('UPDATE messages SET seen = ?, flagged = ?, keywords = ? WHERE folder_id = ? AND uid = ?',
          +f.seen, +f.flagged, JSON.stringify(f.keywords), folderId, uid)
      }
      this.addLocalTags(folderId)
    })
  }

  /** Keeps the folder's unread count in step. */
  deleteMessages(folderId: number, uids: number[]): void {
    if (uids.length === 0) return
    const which = 'folder_id = ? AND uid IN (SELECT value FROM json_each(?))'
    const list = JSON.stringify(uids)
    this.transaction(() => {
      const { unread } = this.get(`SELECT count(*) AS unread FROM messages WHERE ${which} AND seen = 0`, folderId, list)!
      this.run(`DELETE FROM messages WHERE ${which}`, folderId, list)
      this.run('UPDATE folders SET unread = max(0, unread - ?) WHERE id = ?', unread, folderId)
    })
  }

  messages({ view, search, limit, threads, keyword, starred, unread, keep = [] }: MessageQuery): MessagePage {
    const where = [view === 'inbox' ? "f.special_use = '\\Inbox'" : 'm.folder_id = ?']
    const params: SQLInputValue[] = view === 'inbox' ? [] : [view]
    for (const word of search.toLowerCase().split(/\s+/).filter(Boolean)) {
      where.push('instr(m.search, ?) > 0')
      params.push(word)
    }
    if (keyword) {
      where.push('EXISTS (SELECT 1 FROM json_each(m.keywords) WHERE value = ?)')
      params.push(keyword)
    }
    if (starred) where.push('m.flagged = 1')
    if (unread) {
      where.push('(m.seen = 0 OR m.id IN (SELECT value FROM json_each(?)))')
      params.push(JSON.stringify(keep))
    }
    const select = `SELECT m.id, m.folder_id, m.thread, m.subject, m.from_name, m.from_address, m.date, m.seen, m.flagged, m.keywords,
      m.has_attachments, f.account_id`
    const from = () => `FROM messages m JOIN folders f ON f.id = m.folder_id WHERE ${where.join(' AND ')}`
    if (threads && !search.trim() && !keyword && !starred && !unread) {
      // Your own answers belong to the conversation too. Not in Trash and the like, nor where Gmail lists them anyway.
      const use = view === 'inbox' ? '\\Inbox' : this.folder(view)?.specialUse ?? null
      const answers = use === null || use === '\\Inbox' || use === '\\Archive'
      const here = where[0]
      const all = `FROM messages m JOIN folders f ON f.id = m.folder_id
        WHERE (${here}${answers ? " OR f.special_use = '\\Sent'" : ''}) AND coalesce(m.thread, -m.id) IN`
      const latest = this.all(
        `SELECT coalesce(m.thread, -m.id) AS thread ${all} (SELECT coalesce(m.thread, -m.id) ${from()})
         GROUP BY 1 ORDER BY max(m.date) DESC, max(m.id) DESC LIMIT ?`,
        ...params, ...params, limit + 1).map((r) => r.thread)
      const rows = this.all(`${select}, m.message_id, NOT (${here}) AS from_sent ${all} (SELECT value FROM json_each(?)) ORDER BY m.date DESC, m.id DESC`,
        ...params, ...params, JSON.stringify(latest.slice(0, limit)))
      // Mail you also sent to yourself is there already.
      const received = new Set(rows.filter((r) => !r.from_sent).map((r) => r.message_id))
      return {
        messages: rows.filter((r) => !r.from_sent || !r.message_id || !received.has(r.message_id))
          .map((r) => (r.from_sent ? { ...toSummary(r), fromSent: true as const } : toSummary(r))),
        more: latest.length > limit
      }
    }
    const rows = this.all(`${select} ${from()} ORDER BY m.date DESC, m.id DESC LIMIT ?`, ...params, limit + 1)
    return { messages: rows.slice(0, limit).map(toSummary), more: rows.length > limit }
  }

  byMessageId(folderId: number, messageId: string): number | null {
    return this.get('SELECT max(id) AS id FROM messages WHERE folder_id = ? AND message_id = ?', folderId, messageId)!.id
  }

  /** Leaves out messages that are gone. */
  locations(ids: number[]): MessageLocation[] {
    return this.all(
      `SELECT m.id, f.account_id, m.folder_id, f.local, f.path, f.uid_validity, m.uid, m.uidl
       FROM messages m JOIN folders f ON f.id = m.folder_id WHERE m.id IN (SELECT value FROM json_each(?))`, JSON.stringify(ids)
    ).map((r) => ({
      id: r.id, accountId: r.account_id, folderId: r.folder_id, local: !!r.local, path: r.path, uidValidity: r.uid_validity, uid: r.uid, uidl: r.uidl
    }))
  }

  summaryOf(id: number): MessageSummary | undefined {
    const r = this.get('SELECT m.*, f.account_id FROM messages m JOIN folders f ON f.id = m.folder_id WHERE m.id = ?', id)
    return r && toSummary(r)
  }

  /** The full message, or undefined while its body has not been downloaded. */
  message(id: number): MessageDetail | undefined {
    const r = this.get(
      `SELECT m.*, f.account_id FROM messages m JOIN folders f ON f.id = m.folder_id
       WHERE m.id = ? AND m.body_loaded = 1`, id)
    return r && {
      ...toSummary(r), to: JSON.parse(r.to_json), cc: JSON.parse(r.cc_json),
      html: r.html, text: r.text, attachments: JSON.parse(r.attachments_json)
    }
  }

  /** Undefined for a message that isn't downloaded, or was before these headers were kept. */
  replyHeaders(id: number): (ReplyHeaders & { messageId: string | null }) | undefined {
    const r = this.get('SELECT message_id, reply_json FROM messages WHERE id = ? AND reply_json IS NOT NULL', id)
    return r && { messageId: r.message_id, ...JSON.parse(r.reply_json) }
  }

  saveBody(id: number, body: MessageBody): void {
    this.run('UPDATE messages SET body_loaded = 1, html = ?, text = ?, attachments_json = ?, has_attachments = ?, reply_json = ? WHERE id = ?',
      body.html, body.text, JSON.stringify(body.attachments), +(body.attachments.length > 0), JSON.stringify(body.reply), id)
  }

  markAllSeen(folderId: number): void {
    this.transaction(() => {
      this.run('UPDATE messages SET seen = 1 WHERE folder_id = ?', folderId)
      this.run('UPDATE folders SET unread = 0 WHERE id = ?', folderId)
    })
  }

  /** Returns the ids of the messages this changed. Keeps their folders' unread counts in step. */
  setFlag(ids: number[], flag: Flag, on: boolean): number[] {
    const rows = this.all(
      `SELECT id, folder_id FROM messages WHERE ${flag} <> ? AND id IN (SELECT value FROM json_each(?))`, +on, JSON.stringify(ids))
    this.transaction(() => {
      for (const row of rows) {
        this.run(`UPDATE messages SET ${flag} = ? WHERE id = ?`, +on, row.id)
        if (flag === 'seen') this.run('UPDATE folders SET unread = max(0, unread + ?) WHERE id = ?', on ? -1 : 1, row.folder_id)
      }
    })
    return rows.map((r) => r.id)
  }

  /** Puts back what the server didn't mention. Runs in a transaction. */
  private addLocalTags(folderId: number): void {
    const rows = this.all(
      `SELECT m.id, l.keyword FROM messages m JOIN folders f ON f.id = m.folder_id
       JOIN local_tags l ON l.account_id = f.account_id AND l.message = ${LOCAL_NAME} WHERE m.folder_id = ?`, folderId)
    for (const { id, keyword } of rows) this.addKeyword(id, keyword)
  }

  private addKeyword(id: number, keyword: string): void {
    this.run(
      `UPDATE messages SET keywords = json_insert(keywords, '$[#]', ?)
       WHERE id = ? AND NOT EXISTS (SELECT 1 FROM json_each(keywords) WHERE value = ?)`, keyword, id, keyword)
  }

  /** Remembers a tag here because the server doesn't, or no longer does so. */
  setLocalTag(ids: number[], keyword: string, local: boolean): void {
    const messages = `SELECT f.account_id, ${LOCAL_NAME} AS message FROM messages m JOIN folders f ON f.id = m.folder_id
      WHERE m.id IN (SELECT value FROM json_each(?))`
    if (local) this.run(`INSERT OR IGNORE INTO local_tags SELECT account_id, message, ? FROM (${messages})`, keyword, JSON.stringify(ids))
    else this.run(`DELETE FROM local_tags WHERE keyword = ? AND (account_id, message) IN (${messages})`, keyword, JSON.stringify(ids))
  }

  /** Returns the ids of the messages this changed. */
  setKeyword(ids: number[], keyword: string, on: boolean): number[] {
    const rows = this.all('SELECT id, keywords FROM messages WHERE id IN (SELECT value FROM json_each(?))', JSON.stringify(ids))
      .map((r) => ({ id: r.id as number, keywords: JSON.parse(r.keywords) as string[] }))
      .filter((r) => r.keywords.includes(keyword) !== on)
    this.transaction(() => {
      for (const { id, keywords } of rows) {
        const next = on ? [...keywords, keyword] : keywords.filter((k) => k !== keyword)
        this.run('UPDATE messages SET keywords = ? WHERE id = ?', JSON.stringify(next), id)
      }
    })
    return rows.map((r) => r.id)
  }
}
