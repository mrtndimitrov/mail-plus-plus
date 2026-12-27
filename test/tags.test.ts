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

const tag = (mail: Mail, name: string) => mail.state().tags.find((t) => t.name === name)!
const edited = (mail: Mail) => mail.state().tags.map(({ id, name, color }) => ({ id: id as number | null, name, color }))

test('tags go to the server and come back from it, and follow a message to another folder', async () => {
  const { server } = await serve(3, ['MOVE', 'UIDPLUS'])
  const { mail, add, list, ids, folder } = client()
  await add('imap', 'anna', server.port)
  assert.deepEqual(mail.state().tags.map((t) => t.keyword), ['$label1', '$label2', '$label3', '$label4', '$label5'])
  await mail.setTag(ids(1, 2), tag(mail, 'Work').id, true)
  await mail.setTag(ids(2), tag(mail, 'Later').id, true)
  const flags = () => server.inbox().messages.map((m: Flagged) => m.flags.filter((f) => f !== '\\Recent'))
  assert.deepEqual(flags(), [['$label2'], ['$label2', '$label5'], []])
  await mail.setTag(ids(1), tag(mail, 'Work').id, false)

  // Another program changes some, in its own spelling, and new mail arrives with one.
  server.inbox().messages[2].flags = ['$Label3', '$Forwarded', '\\Seen']
  server.append(raw(4), ['$label1'])
  await mail.syncAll()
  assert.deepEqual(list().map((m) => m.keywords), [['$label1'], ['$label3', '$forwarded'], ['$label2', '$label5'], []])
  const work = (view: 'inbox' | number) => subjects(mail.messages({ view, search: '', limit: 10, threads: true, keyword: '$label2' }).messages)
  assert.deepEqual(work('inbox'), ['Message 2'])

  await mail.moveMessages(ids(2), folder('Projects').id)
  await mail.sync(folder('Projects').id)
  assert.deepEqual([work('inbox'), work(folder('Projects').id)], [[], ['Message 2']])
})

test('tags the server does not accept are kept here, through syncs, moves and a renumbered folder', async () => {
  const noId = raw(3).replace(/Message-ID: .*\r\n/, '')
  const server = await startServer('anna', [raw(1), raw(2), noId], [], ['MOVE', 'UIDPLUS'])
  cleanup.push(server.stop)
  const { mail, add, list, ids, folder } = client()
  for (const path of ['INBOX', 'Projects']) server.folder(path).allowPermanentFlags = false
  await add('imap', 'anna', server.port)
  const work = tag(mail, 'Work').id
  const tagged = (view: 'inbox' | number = 'inbox') => subjects(mail.messages({ view, search: '', limit: 10, keyword: '$label2' }).messages)
  await mail.setTag(ids(1, 2, 3), work, true)
  await mail.setTag(ids(2), work, false)
  await mail.syncAll()
  assert.deepEqual(tagged(), ['Message 3', 'Message 1'])
  assert.ok(server.inbox().messages.every((m: Flagged) => !m.flags.includes('$label2')))

  await mail.moveMessages(ids(1), folder('Projects').id)
  await mail.sync(folder('Projects').id)
  assert.deepEqual([tagged(), tagged(folder('Projects').id)], [['Message 3'], ['Message 1']])
  await mail.setTag(ids(2), work, true)
  server.inbox().uidvalidity += 1
  mail.close()
  await mail.syncAll()
  assert.ok(tagged().includes('Message 2'))

  await mail.setTag(ids(2), work, false)
  await mail.syncAll()
  assert.ok(!tagged().includes('Message 2'))
  assert.deepEqual(list().find((m) => m.subject === 'Message 2')!.keywords, [])
})

test('a tag is taken off again when the server cannot be reached', async () => {
  const { server } = await serve(2)
  const { mail, add, list, ids } = client()
  await add('imap', 'anna', server.port)
  await server.stop()
  mail.close()
  await assert.rejects(mail.setTag(ids(1), tag(mail, 'Work').id, true), /127\.0\.0\.1/)
  assert.deepEqual(list().map((m) => m.keywords), [[], []])
})

test('POP3 tags are kept here and survive a sync', async () => {
  const server = await startPop3('anna', messages(2))
  cleanup.push(server.stop)
  const { mail, add, list, ids } = client()
  await add('pop3', 'anna', server.port)
  await mail.setTag(ids(1), tag(mail, 'Personal').id, true)
  await mail.syncAll()
  assert.deepEqual(list().map((m) => m.keywords), [[], ['$label3']])
})

test('tags can be added, renamed, reordered and removed', async () => {
  const { server } = await serve(1)
  const { mail, add, list, ids } = client()
  await add('imap', 'anna', server.port)
  const [urgent, work, ...rest] = edited(mail)
  mail.setTags([{ ...work!, name: ' Office ' }, urgent!, ...rest.slice(1),
    { id: null, name: 'Tax 2026', color: '#0B7285' }, { id: null, name: 'Семейство', color: '#c2255c' }, { id: null, name: 'Junk', color: '#c2255c' }])
  const tags = mail.state().tags
  assert.deepEqual(tags.map((t) => t.name), ['Office', 'Urgent', 'To do', 'Later', 'Tax 2026', 'Семейство', 'Junk'])
  assert.deepEqual([tags[0]!.keyword, tags[4]!.keyword, tags[4]!.color], ['$label2', 'tax_2026', '#0b7285'])
  // Would otherwise be the mark spam filters set, or not be plain ASCII.
  for (const t of tags.slice(5)) assert.match(t.keyword, /^tag-[0-9a-f]{16}$/)
  await mail.setTag(ids(1), tags[5]!.id, true)
  assert.ok(server.inbox().messages[0].flags.includes(tags[5]!.keyword))

  // The same name finds the messages again.
  mail.setTags(edited(mail).filter((t) => t.name !== 'Семейство'))
  await assert.rejects(mail.setTag(ids(1), tags[5]!.id, true), /removed/)
  mail.setTags([...edited(mail), { id: null, name: 'семейство', color: '#000000' }])
  assert.ok(list()[0]!.keywords.includes(mail.state().tags.at(-1)!.keyword))
  // "Work" is taken by the renamed tag.
  mail.setTags([...edited(mail), { id: null, name: 'Work', color: '#000000' }])
  assert.equal(mail.state().tags.at(-1)!.keyword, 'work')

  const before = mail.state().tags
  for (const [name, color, message] of [['  ', '#000000', /needs a name/], ['office', '#000000', /two tags/], ['x'.repeat(41), '#000000', /40/], ['New', 'red;', /color/]] as const) {
    assert.throws(() => mail.setTags([...edited(mail), { id: null, name, color }]), message)
  }
  assert.deepEqual(mail.state().tags, before)
})
