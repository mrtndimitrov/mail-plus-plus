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

type Flagged = { flags: string[]; raw: string }

function client() {
  const vault = { encrypt: (p: string) => new TextEncoder().encode(p), decrypt: (d: Uint8Array) => new TextDecoder().decode(d) }
  const mail = new Mail(new Store(':memory:'), vault, () => {})
  cleanup.push(() => mail.close())
  const add = async (protocol: AccountInput['protocol'], username: string, port: number) => {
    await mail.addAccount({ protocol, username, port, name: username, email: `${username}@example.com`, password: PASSWORD, host: '127.0.0.1', security: 'none' })
    await mail.syncAll()
  }
  const list = (view: 'inbox' | number = 'inbox') => mail.messages({ view, search: '', limit: 1000 }).messages
  const ids = (...numbers: number[]) => numbers.map((n) => list().find((m) => m.subject === `Message ${n}`)!.id)
  const folder = (path: string) => mail.state().folders.find((f) => f.path === path)!
  return { mail, add, list, ids, folder }
}

const messages = (count: number) => Array.from({ length: count }, (_, i) => raw(i + 1))
const subjects = (list: { subject: string }[]) => list.map((m) => m.subject)

async function serve(count: number, plugins: string[] = []) {
  const server = await startServer('anna', messages(count), [], plugins)
  cleanup.push(server.stop)
  const numbers = (path: string) => server.folder(path).messages.map((m: Flagged) => Number(/Subject: Message (\d+)/.exec(m.raw.toString())?.[1]))
  return { server, numbers }
}

test('several messages are marked at once, across accounts, and undone only where it fails', async () => {
  const { server } = await serve(3)
  const other = await startServer('boris', [raw(4)])
  cleanup.push(other.stop)
  const { mail, add, list, ids, folder } = client()
  await add('imap', 'anna', server.port)
  await add('imap', 'boris', other.port)
  await mail.setFlag(ids(1, 3), 'seen', true)
  await mail.setFlag(ids(2, 4), 'flagged', true)
  const flags = () => server.inbox().messages.map((m: Flagged) => m.flags.filter((f) => f !== '\\Recent'))
  assert.deepEqual(flags(), [['\\Seen'], ['\\Flagged'], ['\\Seen']])
  assert.equal(folder('INBOX').unread, 1)
  await mail.setFlag(ids(2), 'flagged', false)
  assert.deepEqual(flags()[1], [])

  await other.stop()
  await mail.setFlag(ids(1), 'flagged', true)
  await assert.rejects(mail.setFlag(ids(1, 4), 'flagged', false), /127\.0\.0\.1/)
  assert.deepEqual(list().map((m) => m.flagged), [true, false, false, false])
})

// Servers without MOVE need a copy followed by a deletion.
for (const plugins of [[], ['UIDPLUS'], ['MOVE', 'UIDPLUS']]) {
  test(`deleting moves to Trash, and deletes for good only there and when confirmed (${plugins.join(', ') || 'basic server'})`, async () => {
    const { server, numbers } = await serve(4, plugins)
    const { mail, add, list, ids, folder } = client()
    await add('imap', 'anna', server.port)
    await mail.deleteMessages(ids(2, 4), false)
    assert.deepEqual(subjects(list()), ['Message 3', 'Message 1'])
    assert.deepEqual([numbers('INBOX'), numbers('Trash')], [[1, 3], [2, 4]])
    assert.equal(folder('INBOX').unread, 2)

    const trash = folder('Trash').id
    await mail.sync(trash)
    const [four, two] = list(trash)
    assert.deepEqual([four!.subject, two!.subject], ['Message 4', 'Message 2'])
    await assert.rejects(mail.deleteMessages([four!.id], false), /only be deleted permanently/)
    assert.deepEqual(numbers('Trash'), [2, 4])
    await mail.deleteMessages([four!.id], true)
    assert.deepEqual([numbers('INBOX'), numbers('Trash'), subjects(list(trash))], [[1, 3], [2], ['Message 2']])
    await mail.syncAll()
    assert.deepEqual(subjects(list()), ['Message 3', 'Message 1'])
  })
}

for (const plugins of [[], ['MOVE', 'UIDPLUS']]) {
  test(`moving to a folder and back keeps the marks (${plugins.join(', ') || 'basic server'})`, async () => {
    const { server, numbers } = await serve(4, plugins)
    const { mail, add, list, ids, folder } = client()
    await add('imap', 'anna', server.port)
    const books = folder('Projects/Книги')
    assert.ok(books, 'the folder with a Cyrillic name exists')
    await mail.setFlag(ids(2), 'seen', true)
    await mail.setFlag(ids(4), 'flagged', true)
    await mail.moveMessages(ids(2, 4), books.id)
    assert.deepEqual([numbers('INBOX'), subjects(list())], [[1, 3], ['Message 3', 'Message 1']])
    assert.equal(folder('INBOX').unread, 2)
    await mail.sync(books.id)
    const there = () => list(books.id).filter((m) => m.subject !== 'In a folder')
    assert.deepEqual(there().map((m) => [m.subject, m.seen, m.flagged]), [['Message 4', false, true], ['Message 2', true, false]])

    // One of these is already where it should go.
    await mail.moveMessages([...ids(3), ...there().map((m) => m.id)], folder('INBOX').id)
    await mail.syncAll()
    assert.deepEqual([numbers('INBOX').sort(), subjects(list())], [[1, 2, 3, 4], ['Message 4', 'Message 3', 'Message 2', 'Message 1']])
    await mail.sync(books.id)
    assert.equal(there().length, 0)
  })
}

test('messages are not moved to another account, a missing folder or while offline', async () => {
  const { server, numbers } = await serve(2)
  const other = await startServer('boris', [raw(3)])
  cleanup.push(other.stop)
  const pop = await startPop3('vera', [raw(4)])
  cleanup.push(pop.stop)
  const { mail, add, list, ids, folder } = client()
  await add('imap', 'anna', server.port)
  const trash = folder('Trash').id
  await add('imap', 'boris', other.port)
  await add('pop3', 'vera', pop.port)
  await assert.rejects(mail.moveMessages(ids(1, 3), trash), /their own account/)
  await assert.rejects(mail.moveMessages(ids(4), trash), /their own account/)
  await assert.rejects(mail.moveMessages(ids(1), 9999), /no longer exists/)
  assert.deepEqual([numbers('INBOX'), numbers('Trash'), list().length], [[1, 2], [], 4])
  await server.stop()
  mail.close()
  await assert.rejects(mail.moveMessages(ids(1), trash), /127\.0\.0\.1/)
  assert.equal(list().length, 4)
})

test('nothing is deleted when the server renumbered the folder or is offline', async () => {
  const { server, numbers } = await serve(3)
  const { mail, add, list, ids } = client()
  await add('imap', 'anna', server.port)
  server.inbox().uidvalidity += 1
  mail.close()
  await assert.rejects(mail.deleteMessages(ids(1), false), /changed on the server/)
  assert.deepEqual([numbers('INBOX'), numbers('Trash')], [[1, 2, 3], []])
  await mail.syncAll()
  await server.stop()
  mail.close()
  await assert.rejects(mail.deleteMessages(ids(1), false), /127\.0\.0\.1/)
  assert.equal(list().length, 3)
})

test('more messages than fit in one command', async () => {
  const { server, numbers } = await serve(620, ['MOVE', 'UIDPLUS'])
  const { mail, add, list } = client()
  await add('imap', 'anna', server.port)
  while (await mail.loadOlder('inbox'));
  assert.equal(list().length, 620)
  await mail.deleteMessages(list().slice(0, 610).map((m) => m.id), false)
  assert.deepEqual([numbers('INBOX').length, numbers('Trash').length, list().length], [10, 610, 10])
})

test('POP3: deleting needs confirmation and is all or nothing, marks survive a sync', async () => {
  const server = await startPop3('anna', messages(4))
  cleanup.push(server.stop)
  const { mail, add, list, ids } = client()
  await add('pop3', 'anna', server.port)
  await mail.setFlag(ids(1), 'flagged', true)
  await mail.setFlag(ids(1), 'seen', true)

  await assert.rejects(mail.deleteMessages(ids(2), false), /only be deleted permanently/)
  assert.ok(!server.commands.includes('DELE'))
  server.state.refuseDelete = 'id-3'
  await assert.rejects(mail.deleteMessages(ids(2, 3), true), /not this one/)
  await mail.syncAll()
  assert.deepEqual([server.box.length, list().length], [4, 4])

  await mail.deleteMessages(ids(2, 4), true)
  assert.deepEqual(server.box.map((m) => m.id), ['id-1', 'id-3'])
  await mail.syncAll()
  assert.deepEqual(list().map((m) => [m.subject, m.flagged, m.seen]), [['Message 3', false, false], ['Message 1', true, true]])
  assert.equal(mail.state().folders[0]!.unread, 1)
})

test('only important messages can be shown, also in conversations and with a search', async () => {
  const { server } = await serve(4)
  const { mail, add, ids } = client()
  await add('imap', 'anna', server.port)
  await mail.setFlag(ids(1, 3), 'flagged', true)
  const starred = (search = '', limit = 10) => mail.messages({ view: 'inbox', search, limit, threads: true, starred: true })
  assert.deepEqual(subjects(starred().messages), ['Message 3', 'Message 1'])
  assert.deepEqual([subjects(starred('message 1').messages), starred('', 1).more], [['Message 1'], true])
})

test('accounts keep the order they are put in, and new ones go last', async () => {
  const servers = await Promise.all(['anna', 'vera', 'eva'].map((name) => startServer(name, [])))
  cleanup.push(...servers.map((s) => s.stop))
  const { mail, add } = client()
  const names = () => mail.state().accounts.map((a) => a.name)
  await add('imap', 'anna', servers[0]!.port)
  await add('imap', 'vera', servers[1]!.port)
  mail.orderAccounts(mail.state().accounts.map((a) => a.id).reverse())
  assert.deepEqual(names(), ['vera', 'anna'])
  await add('imap', 'eva', servers[2]!.port)
  assert.deepEqual(names(), ['vera', 'anna', 'eva'])
})

test('only unread messages can be shown, with those read since', async () => {
  const { server } = await serve(4)
  const { mail, add, ids } = client()
  await add('imap', 'anna', server.port)
  await mail.setFlag(ids(1, 2, 3, 4), 'seen', false)
  await mail.setFlag(ids(2, 3), 'seen', true)
  const unread = (keep: number[] = [], more = {}) => subjects(mail.messages({ view: 'inbox', search: '', limit: 10, threads: true, unread: true, keep, ...more }).messages)
  assert.deepEqual(unread(), ['Message 4', 'Message 1'])
  assert.deepEqual(unread(ids(3)), ['Message 4', 'Message 3', 'Message 1'])
  await mail.setFlag(ids(1, 2), 'flagged', true)
  assert.deepEqual(unread([], { starred: true }), ['Message 1'])
})
