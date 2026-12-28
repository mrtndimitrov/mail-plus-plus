import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import type { AccountInput } from '../src/shared/types.ts'
import { firstSuccess, parseAutoconfig, preferImap } from '../src/main/discover.ts'
import { Mail, nameFromAddress } from '../src/main/mail.ts'
import { Store } from '../src/main/store.ts'
import { PASSWORD, raw, startServer } from './server.ts'

const cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i)

async function serve(user: string, messages: (string | object)[], sent: string[] = []) {
  const server = await startServer(user, messages, sent)
  cleanup.push(server.stop)
  return server
}

function createMail() {
  const store = new Store(':memory:')
  const vault = {
    encrypt: (p: string) => new TextEncoder().encode(p),
    decrypt: (d: Uint8Array) => new TextDecoder().decode(d)
  }
  const mail = new Mail(store, vault, () => {})
  cleanup.push(() => mail.close())
  return { mail, store }
}

const input = (user: string, port: number, change: Partial<AccountInput> = {}): AccountInput => ({
  name: user, email: `${user}@example.com`, username: user, password: PASSWORD,
  protocol: 'imap', host: '127.0.0.1', port, security: 'none', ...change
})

const all = { view: 'inbox', search: '', limit: 1000 } as const

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('Condition not met within 5 seconds')
}

test('two accounts share one inbox, and one failing leaves the other working', async () => {
  const [a, b] = [await serve('anna', [raw(1), raw(3)]), await serve('boris', [raw(2)])]
  const { mail } = createMail()
  await mail.addAccount(input('anna', a.port))
  // Different server on the same test machine: only the username tells them apart.
  await mail.addAccount(input('boris', b.port))
  await mail.syncAll()

  assert.deepEqual(mail.messages(all).messages.map((m) => m.subject), ['Message 3', 'Message 2', 'Message 1'])
  const [anna, boris] = mail.state().accounts
  assert.notEqual(anna!.color, boris!.color)

  await b.stop()
  a.append(raw(4))
  await mail.syncAll()
  assert.equal(mail.messages(all).messages.length, 4)
  assert.equal(mail.state().status[anna!.id]!.error, null)
  assert.match(mail.state().status[boris!.id]!.error!, /127\.0\.0\.1/)

  mail.removeAccount(anna!.id)
  assert.deepEqual(mail.messages(all).messages.map((m) => m.subject), ['Message 2'])
})

test('a wrong password or a duplicate is refused and nothing is saved', async () => {
  const server = await serve('anna', [])
  const { mail } = createMail()
  await assert.rejects(mail.addAccount(input('anna', server.port, { password: 'nope' })), /rejected the username or password/)
  assert.equal(mail.state().accounts.length, 0)
  await mail.addAccount(input('anna', server.port))
  await assert.rejects(mail.addAccount(input('anna', server.port)), /already added/)
})

test('STARTTLS is never downgraded to an unencrypted sign-in', async () => {
  const server = await serve('anna', [])
  const { mail } = createMail()
  await assert.rejects(mail.addAccount(input('anna', server.port, { security: 'starttls' })))
  assert.equal(mail.state().accounts.length, 0)
})

test('folders are ordered and can be opened', async () => {
  const server = await serve('anna', [])
  const { mail } = createMail()
  await mail.addAccount(input('anna', server.port))
  await mail.syncAll()
  const folders = mail.state().folders
  assert.deepEqual(folders.map((f) => f.path), ['INBOX', 'Sent', 'Trash', 'Projects', 'Projects/Книги', 'Projects old'])
  const books = folders[4]!
  await mail.sync(books.id)
  assert.equal(mail.messages({ ...all, view: books.id }).messages[0]!.subject, 'In a folder')
})

test('an account can be left out of the total unread count', async () => {
  const [a, b] = [await serve('anna', [raw(1), raw(2)]), await serve('boris', [raw(3)])]
  const { mail, store } = createMail()
  const anna = await mail.addAccount(input('anna', a.port))
  await mail.addAccount(input('boris', b.port))
  await mail.syncAll()
  assert.equal(store.inboxUnread(), 3)
  mail.setPreferences(anna.id, { countUnread: false })
  mail.setPreferences(anna.id, { name: 'Anna' })
  assert.equal(store.inboxUnread(), 1)
  assert.deepEqual(mail.state().accounts.map((x) => x.countUnread), [false, true])
  assert.equal(store.inbox(anna.id)!.unread, 2)
})

test('large folders download in pages', async () => {
  const server = await serve('anna', range(1, 1150).map((n) => raw(n)))
  const { mail } = createMail()
  await mail.addAccount(input('anna', server.port))
  await mail.syncAll()
  const count = () => mail.messages({ ...all, limit: 2000 }).messages.length
  assert.equal(count(), 1000)
  assert.equal(mail.messages({ ...all, limit: 50 }).more, true)
  assert.equal(await mail.loadOlder('inbox'), true)
  assert.equal(count(), 1100)
  assert.equal(await mail.loadOlder('inbox'), false)
  assert.deepEqual(mail.messages({ ...all, limit: 2000 }).messages.map((m) => m.subject), range(1, 1150).reverse().map((n) => `Message ${n}`))
})

test('sync picks up new mail, flag changes and deletions', async () => {
  const server = await serve('anna', [raw(1), raw(2), raw(3)])
  const { mail } = createMail()
  await mail.addAccount(input('anna', server.port))
  await mail.syncAll()
  assert.equal(mail.state().folders[0]!.unread, 3)

  server.inbox().messages[0].flags.push('\\Seen')
  server.inbox().messages.splice(1, 1)
  server.append(raw(4))
  mail.close()
  await mail.syncAll()
  assert.deepEqual(mail.messages(all).messages.map((m) => [m.subject, m.seen]),
    [['Message 4', false], ['Message 3', false], ['Message 1', true]])
  assert.equal(mail.state().folders[0]!.unread, 2)

  server.inbox().messages.length = 0
  mail.close()
  await mail.syncAll()
  assert.equal(mail.messages(all).messages.length, 0)
})

test('each account is checked at its own interval, and less often while it fails', async () => {
  const [a, b] = [await serve('anna', [raw(1)]), await serve('boris', [raw(2)])]
  const { mail } = createMail()
  const anna = await mail.addAccount(input('anna', a.port))
  const boris = await mail.addAccount(input('boris', b.port))
  assert.deepEqual([anna.showImages, anna.showImagesInJunk, anna.checkSeconds], [true, false, 120])
  await mail.syncAll()
  mail.setPreferences(anna.id, { checkSeconds: 30, showImages: false })
  assert.equal(anna.countUnread, true)
  assert.deepEqual(mail.state().accounts.map((x) => [x.name, x.showImages, x.checkSeconds]), [['anna', false, 30], ['boris', true, 120]])
  mail.setPreferences(anna.id, { showImagesInJunk: true })
  assert.deepEqual(mail.state().accounts.map((x) => [x.showImages, x.showImagesInJunk]), [[false, true], [true, false]])
  for (const checkSeconds of [29, 1.5, NaN, 86_401]) assert.throws(() => mail.setPreferences(anna.id, { checkSeconds }), /from 30 to 86400/)

  const checking = (seconds: number) => {
    mail.checkDue(Date.now() + seconds * 1000)
    return [anna, boris].map((x) => mail.state().status[x.id]!.syncing)
  }
  assert.deepEqual(checking(25), [false, false])
  assert.deepEqual(checking(35), [true, false])
  await mail.syncAll()
  assert.deepEqual(checking(125), [true, true])
  await mail.syncAll()
  await a.stop()
  await mail.syncAll()
  assert.ok(mail.state().status[anna.id]!.error)
  assert.deepEqual(checking(60), [false, false])
  assert.deepEqual(checking(125), [true, true])
  await mail.syncAll()
})

test('accounts follow the defaults, except where they have their own choice', async () => {
  const [a, b] = [await serve('anna', [raw(1)]), await serve('boris', [raw(2)])]
  const { mail } = createMail()
  const anna = await mail.addAccount(input('anna', a.port))
  mail.setPreferences(anna.id, { showImages: true, checkSeconds: 60 })
  mail.setDefaults({ showImages: false, showImagesInJunk: true, checkSeconds: 300, ai: 'claude' })
  await mail.addAccount(input('boris', b.port))
  const inEffect = () => mail.state().accounts.map((x) => [x.showImages, x.showImagesInJunk, x.checkSeconds])
  assert.deepEqual(inEffect(), [[true, true, 60], [false, true, 300]])
  mail.setPreferences(anna.id, { showImages: null, checkSeconds: null, showImagesInJunk: false })
  assert.deepEqual(inEffect(), [[false, false, 300], [false, true, 300]])
  assert.throws(() => mail.setDefaults({ ...mail.state().defaults, checkSeconds: 5 }), /from 30 to 86400/)
  assert.equal(mail.state().defaults.checkSeconds, 300)
  await mail.syncAll()
})

test('choices made before there were defaults are kept', () => {
  const folder = mkdtempSync(join(tmpdir(), 'mail-test-'))
  const file = join(folder, 'mail.db')
  const first = new Store(file)
  for (const name of ['Same', 'Changed']) {
    first.addAccount({ protocol: 'imap', name, email: 'a@b.c', host: 'h', port: 1, security: 'tls', username: name }, new Uint8Array([1]))
  }
  first.close()
  const db = new DatabaseSync(file)
  db.exec(`DROP TABLE rule_queue; DROP TABLE rule_log; DROP TABLE rules; ALTER TABLE accounts DROP COLUMN ai_rules; ALTER TABLE accounts DROP COLUMN count_unread; ALTER TABLE folders DROP COLUMN last_uid; ALTER TABLE folders DROP COLUMN local; DROP TABLE local_mail; ALTER TABLE accounts DROP COLUMN own_show_images; ALTER TABLE accounts DROP COLUMN own_show_images_in_junk;
    ALTER TABLE accounts DROP COLUMN own_check_seconds; ALTER TABLE accounts DROP COLUMN own_summaries; DROP TABLE ai; DROP TABLE summaries; DROP TABLE defaults; DROP TABLE tags; DROP TABLE local_tags; DROP TABLE contacts; DROP TABLE shared_contacts; DROP TABLE drafts; ALTER TABLE accounts DROP COLUMN position; DROP TABLE remembered; ALTER TABLE accounts DROP COLUMN outgoing_json; ALTER TABLE messages DROP COLUMN reply_json; ALTER TABLE messages DROP COLUMN keywords;
    ALTER TABLE accounts ADD COLUMN show_images INTEGER NOT NULL DEFAULT 1;
    ALTER TABLE accounts ADD COLUMN show_images_in_junk INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE accounts ADD COLUMN check_seconds INTEGER NOT NULL DEFAULT 120;
    UPDATE accounts SET show_images = 0, show_images_in_junk = 1, check_seconds = 45 WHERE name = 'Changed';
    PRAGMA user_version = 6`)
  db.close()
  const store = new Store(file)
  assert.deepEqual(store.accounts().map((x) => x.own), [
    { showImages: null, showImagesInJunk: null, checkSeconds: null, ai: null }, { showImages: false, showImagesInJunk: true, checkSeconds: 45, ai: null }
  ])
  store.close()
  rmSync(folder, { recursive: true })
})

test('new mail arrives without asking for it', async () => {
  const server = await serve('anna', [raw(1)])
  const { mail } = createMail()
  await mail.addAccount(input('anna', server.port))
  await mail.syncAll()
  // The server announces it only to a connection that is idling, which starts a moment after a sync.
  await new Promise((resolve) => setTimeout(resolve, 1300))
  server.append(raw(2))
  await until(() => mail.messages(all).messages.length === 2)

  // Also after another folder was open.
  await mail.sync(mail.state().folders.find((f) => f.specialUse !== '\\Inbox' && f.selectable)!.id)
  await new Promise((resolve) => setTimeout(resolve, 2500))
  server.append(raw(3))
  await until(() => mail.messages(all).messages.length === 3)
})

test('a changed UIDVALIDITY discards the cached messages', async () => {
  const server = await serve('anna', [raw(1), raw(2)])
  const { mail } = createMail()
  await mail.addAccount(input('anna', server.port))
  await mail.syncAll()
  const before = mail.messages(all).messages.map((m) => m.id)
  server.inbox().uidvalidity += 1
  mail.close()
  await mail.syncAll()
  const after = mail.messages(all).messages.map((m) => m.id)
  assert.equal(after.length, 2)
  assert.ok(after.every((id) => !before.includes(id)))
})

test('bodies, inline images and attachments', async () => {
  const mime = [
    'From: =?UTF-8?B?0JjQstCw0L0=?= <ivan@example.com>', 'To: me@example.com', 'Subject: =?UTF-8?B?0J7RgtGH0LXRgg==?=',
    'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary=mix', '',
    '--mix', 'Content-Type: multipart/related; boundary=rel', '',
    '--rel', 'Content-Type: text/html; charset=utf-8', '', '<p>Здравей</p><img src="cid:logo">',
    '--rel', 'Content-Type: image/png', 'Content-ID: <logo>', 'Content-Transfer-Encoding: base64', '', 'iVBORw0KGgo=', '--rel--',
    '--mix', 'Content-Type: text/plain; name=notes.txt', 'Content-Disposition: attachment; filename=notes.txt', '', 'the notes', '--mix--', ''
  ].join('\r\n')
  const server = await serve('anna', [mime])
  const { mail } = createMail()
  await mail.addAccount(input('anna', server.port))
  await mail.syncAll()

  const [summary] = mail.messages({ ...all, search: 'ОТЧ иван' }).messages
  assert.equal(summary!.subject, 'Отчет')
  assert.equal(summary!.from.name, 'Иван')
  assert.equal(summary!.hasAttachments, true)
  assert.equal(mail.messages({ ...all, search: 'missing' }).messages.length, 0)

  const message = await mail.message(summary!.id)
  assert.match(message.html!, /Здравей.*data:image\/png;base64/s)
  assert.deepEqual(message.attachments.map((a) => a.filename), ['notes.txt'])
  assert.equal((await mail.attachment(message.id, 0)).toString().trim(), 'the notes')

  await server.stop()
  assert.equal((await mail.message(summary!.id)).subject, 'Отчет', 'opened messages stay readable offline')
})

test('reading marks the message on the server, and a failure is undone', async () => {
  const server = await serve('anna', [raw(1)])
  const { mail } = createMail()
  await mail.addAccount(input('anna', server.port))
  await mail.syncAll()
  const id = mail.messages(all).messages[0]!.id
  await mail.setFlag([id], 'seen', true)
  assert.ok(server.inbox().messages[0].flags.includes('\\Seen'))
  assert.equal(mail.state().folders[0]!.unread, 0)

  await server.stop()
  mail.close()
  await assert.rejects(mail.setFlag([id], 'seen', false))
  assert.equal(mail.messages(all).messages[0]!.seen, true)
  assert.equal(mail.state().folders[0]!.unread, 0)
})

test('marking all as read covers mail not downloaded yet, and one failing account', async () => {
  const [a, b] = [await serve('anna', range(1, 150).map((n) => raw(n))), await serve('boris', [raw(1)])]
  const { mail } = createMail()
  await mail.addAccount(input('anna', a.port))
  await mail.addAccount(input('boris', b.port))
  await mail.syncAll()
  const books = mail.state().folders.find((f) => f.name === 'Книги')!
  await b.stop()
  await assert.rejects(mail.markAllRead('inbox'), /127\.0\.0\.1/)
  assert.ok(a.inbox().messages.every((m: { flags: string[] }) => m.flags.includes('\\Seen')))
  const inboxes = () => mail.state().folders.filter((f) => f.specialUse === '\\Inbox').map((f) => f.unread)
  assert.deepEqual(inboxes(), [0, 1])
  assert.equal(mail.messages(all).messages.filter((m) => !m.seen).length, 1)
  assert.equal(mail.state().folders.find((f) => f.id === books.id)!.unread, 1, 'other folders are left alone')

  a.append(raw(151))
  await mail.syncAll()
  assert.deepEqual(inboxes(), [1, 1])
})

test('editing an account keeps the password when it is left empty', async () => {
  const server = await serve('anna', [raw(1)])
  const { mail } = createMail()
  const { id } = await mail.addAccount(input('anna', server.port))
  await mail.syncAll()
  await mail.updateAccount(id, input('anna', server.port, { name: 'Work', password: '' }))
  await mail.syncAll()
  assert.equal(mail.state().accounts[0]!.name, 'Work')
  assert.equal(mail.state().status[id]!.error, null)
  assert.equal(mail.messages(all).messages.length, 1)
})

test('without a name, the account takes the one its owner uses in their mail', async () => {
  const message = (from: string, to: string) => `From: ${from}\r\nTo: ${to}\r\nSubject: x\r\n\r\nx`
  const inbox = [message('X <x@example.com>', 'Annie <Anna@example.com>')]
  const sent = [message('=?UTF-8?B?0JDQvdC90LA=?= <anna@example.com>', 'x@example.com'), message('anna@example.com', 'x@example.com')]
  const { mail } = createMail()
  const add = async (server: { port: number }) =>
    (await mail.addAccount(input('anna', server.port, { name: '', email: 'anna@example.com' })))

  const bySent = await add(await serve('anna', inbox, sent))
  assert.equal(bySent.name, 'Анна')
  mail.removeAccount(bySent.id)
  const byInbox = await add(await serve('anna', inbox))
  assert.equal(byInbox.name, 'Annie')
  mail.removeAccount(byInbox.id)
  const byAddress = await add(await serve('anna', []))
  assert.equal(byAddress.name, 'Anna')

  mail.setPreferences(byAddress.id, { name: ' Work ' })
  assert.equal(mail.state().accounts[0]!.name, 'Work')
  assert.throws(() => mail.setPreferences(byAddress.id, { name: ' ' }), /Enter a name/)
  assert.equal(nameFromAddress('ivan.petrov+news@example.com'), 'Ivan Petrov')
})

test('discovery prefers earlier lookups and does not wait for later ones', async () => {
  const later = (value: string, ms: number) => new Promise<string>((resolve) => setTimeout(resolve, ms, value))
  assert.equal(await firstSuccess([Promise.reject(new Error()), later('preferred', 20), later('fast', 1), new Promise<string>(() => {})]), 'preferred')
  assert.equal(await firstSuccess([Promise.reject(new Error())]), undefined)
})

test('discovery only settles for POP3 when IMAP does not turn up soon', async () => {
  const later = (value: string, ms: number) => new Promise<string>((resolve) => setTimeout(resolve, ms, value))
  const never = new Promise<string>(() => {})
  const failed = () => Promise.reject(new Error())
  assert.equal(await preferImap([later('imap', 30)], [later('pop3', 1)], 500), 'imap')
  assert.equal(await preferImap([later('slow imap', 60), later('imap', 1)], [later('pop3', 1)], 20), 'slow imap')
  assert.equal(await preferImap([never], [failed(), later('pop3', 1)], 20), 'pop3')
  assert.equal(await preferImap([failed()], [later('pop3', 1)], 5000), 'pop3')
  assert.equal(await preferImap([failed()], [failed()], 20), undefined)
})

test('autoconfig: takes the encrypted IMAP server and fills in placeholders', () => {
  const xml = `<incomingServer type="pop3"><hostname>pop.x.bg</hostname></incomingServer>
    <incomingServer type="imap"><hostname>plain.x.bg</hostname><port>143</port><socketType>plain</socketType></incomingServer>
    <incomingServer type="imap"><hostname>mail.%EMAILDOMAIN%</hostname><port>143</port>
      <socketType>STARTTLS</socketType><username>%EMAILLOCALPART%</username></incomingServer>`
  assert.deepEqual(parseAutoconfig(xml, 'ivan@x.bg', 'imap'), { protocol: 'imap', host: 'mail.x.bg', port: 143, security: 'starttls', username: 'ivan' })
  assert.equal(parseAutoconfig(xml, 'ivan@x.bg', 'pop3'), undefined, 'no encryption stated')
  assert.equal(parseAutoconfig('<html></html>', 'ivan@x.bg', 'imap'), undefined)
})
