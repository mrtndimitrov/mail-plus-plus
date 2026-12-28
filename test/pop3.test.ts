import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { Mail } from '../src/main/mail.ts'
import { Store } from '../src/main/store.ts'
import type { AccountInput } from '../src/shared/types.ts'
import { startPop3 } from './pop3-server.ts'
import { PASSWORD, raw, startServer } from './server.ts'

const cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

async function setup(messages: string[], options?: { top: boolean }) {
  const server = await startPop3('anna', messages, options)
  cleanup.push(server.stop)
  const store = new Store(':memory:')
  const vault = { encrypt: (p: string) => new TextEncoder().encode(p), decrypt: (d: Uint8Array) => new TextDecoder().decode(d) }
  const mail = new Mail(store, vault, () => {})
  cleanup.push(() => mail.close())
  const input: AccountInput = {
    protocol: 'pop3', name: 'Anna', email: 'anna@example.com', username: 'anna', password: PASSWORD,
    host: '127.0.0.1', port: server.port, security: 'none'
  }
  const add = async (change: Partial<AccountInput> = {}) => {
    const account = await mail.addAccount({ ...input, ...change })
    await mail.syncAll()
    return account
  }
  const list = () => mail.messages({ view: 'inbox', search: '', limit: 2000 }).messages
  return { server, mail, input, add, list }
}

const subjects = (from: number, to: number) => Array.from({ length: from - to + 1 }, (_, i) => `Message ${from - i}`)

test('POP3: shows the inbox beside IMAP accounts, and never deletes from the server', async () => {
  const { server, mail, add, input, list } = await setup([raw(1), raw(3)])
  const imap = await startServer('boris', [raw(2)])
  cleanup.push(imap.stop)
  const { id } = await add()
  await mail.addAccount({ ...input, protocol: 'imap', email: 'boris@example.com', username: 'boris', port: imap.port })
  await mail.syncAll()
  assert.deepEqual(list().map((m) => m.subject), ['Message 3', 'Message 2', 'Message 1'])
  assert.deepEqual(mail.state().folders.filter((f) => f.accountId === id).map((f) => [f.name, f.specialUse, f.unread]), [['Inbox', '\\Inbox', 2], ['Sent', '\\Sent', 0]])
  assert.equal(mail.state().status[id]!.error, null)

  await mail.message(list()[0]!.id)
  mail.removeAccount(id)
  assert.equal(server.box.length, 2)
  assert.ok(!server.commands.includes('DELE'))
})

test('POP3: sync adds new mail, drops removed mail and keeps read marks', async () => {
  const { server, mail, add, list } = await setup([raw(1), raw(2), raw(3)])
  await add()
  await mail.setFlag([list()[0]!.id], 'seen', true)
  server.box.splice(1, 1)
  server.append(raw(4))
  await mail.syncAll()
  assert.deepEqual(list().map((m) => [m.subject, m.seen]), [['Message 4', false], ['Message 3', true], ['Message 1', false]])
  assert.equal(mail.state().folders[0]!.unread, 2)

  await mail.markAllRead('inbox')
  await mail.syncAll()
  assert.equal(mail.state().folders[0]!.unread, 0)
  assert.ok(list().every((m) => m.seen))
  await mail.setFlag([list()[0]!.id], 'seen', false)

  await server.stop()
  await mail.syncAll()
  assert.equal(mail.state().folders[0]!.unread, 1, 'being offline does not lose the count')
  assert.match(mail.state().status[1]!.error!, /127\.0\.0\.1/)
})

test('POP3: large mailboxes download in pages', async () => {
  const { server, mail, add, list } = await setup(Array.from({ length: 1150 }, (_, i) => raw(i + 1)))
  await add()
  assert.deepEqual(list().map((m) => m.subject), subjects(1150, 151))
  server.append(raw(1151))
  await mail.syncAll()
  assert.deepEqual(list().map((m) => m.subject), subjects(1151, 151), 'a sync leaves older mail alone')
  assert.equal(await mail.loadOlder('inbox'), true)
  assert.equal(await mail.loadOlder('inbox'), false)
  assert.deepEqual(list().map((m) => m.subject), subjects(1151, 1))
})

test('POP3: reads headers, bodies and attachments exactly, however they are split up', async () => {
  const big = 'x'.repeat(300_000)
  const mime = [
    'Received: from a by b; Thu, 01 Jan 2026 10:00:00 +0000',
    'From: =?UTF-8?B?0JjQstCw0L0=?= <ivan@example.com>', 'To: "Anna P" <Anna@example.com>', 'Subject: =?UTF-8?B?0J7RgtGH0LXRgg==?=',
    'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary=mix', '',
    '--mix', 'Content-Type: text/plain; charset=utf-8', '', 'Здравей', '.', '..two', '.one',
    '--mix', 'Content-Type: text/plain; name=notes.txt', 'Content-Disposition: attachment; filename=notes.txt', '', big, '--mix--', ''
  ].join('\r\n')
  const { server, mail, add, list } = await setup([mime])
  const account = await add({ name: '' })
  assert.equal(account.name, 'Anna P')
  const [summary] = list()
  assert.deepEqual([summary!.subject, summary!.from.name, summary!.hasAttachments, summary!.date],
    ['Отчет', 'Иван', true, Date.UTC(2026, 0, 1, 10)])
  const message = await mail.message(summary!.id)
  assert.match(message.text, /Здравей\r?\n\.\r?\n\.\.two\r?\n\.one/)
  assert.deepEqual(message.attachments.map((a) => a.filename), ['notes.txt'])
  assert.equal((await mail.attachment(message.id, 0)).toString().trim(), big)

  server.box.length = 0
  await assert.rejects(mail.attachment(message.id, 0), /no longer on the server/)
})

test('POP3: works without TOP and with an empty mailbox', async () => {
  const { server, mail, add, list } = await setup([], { top: false })
  await add()
  assert.equal(mail.state().status[1]!.error, null)
  assert.equal(await mail.loadOlder('inbox'), false)
  server.append(raw(1))
  await mail.syncAll()
  assert.equal(list()[0]!.subject, 'Message 1')
})

test('POP3: explains a wrong password and a busy mailbox, and never signs in unencrypted by surprise', async () => {
  const { server, mail, add } = await setup([raw(1)])
  await assert.rejects(add({ password: 'nope' }), /rejected the username or password.*POP3 access/)
  await assert.rejects(add({ username: 'anna\r\nDELE 1' }), /single line/)
  server.commands.length = 0
  await assert.rejects(add({ security: 'starttls' }), /secure connection/)
  assert.deepEqual(server.commands.filter((c) => c !== 'QUIT'), ['STLS'])
  server.state.locked = true
  await assert.rejects(add(), /Another program is reading this mailbox/)
  assert.equal(mail.state().accounts.length, 0)

  server.state.locked = false
  await add()
  await Promise.all([mail.syncAll(), mail.message(1), mail.sync(1)])
  assert.equal(mail.state().status[1]!.error, null, 'the app never locks itself out')
})

test('POP3: switching an account to IMAP starts its cache over', async () => {
  const { mail, add, input, list } = await setup([raw(1)])
  const imap = await startServer('anna', [raw(7)])
  cleanup.push(imap.stop)
  const { id } = await add()
  await mail.updateAccount(id, { ...input, protocol: 'imap', port: imap.port, password: '' })
  await mail.syncAll()
  assert.deepEqual(list().map((m) => m.subject), ['Message 7'])
  assert.equal(mail.state().accounts[0]!.protocol, 'imap')
})
