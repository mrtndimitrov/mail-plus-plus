import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { Mail } from '../src/main/mail.ts'
import { Store } from '../src/main/store.ts'
import type { AccountInput } from '../src/shared/types.ts'
import { startPop3 } from './pop3-server.ts'
import { PASSWORD, startServer } from './server.ts'

const cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

/** A message named `id`, sent in minute `minute`, with the given reply headers. */
function mail(id: string, minute: number, headers: Record<string, string> = {}): string {
  const date = new Date(Date.UTC(2026, 0, 1, 0, minute)).toUTCString().replace('GMT', '+0000')
  const extra = Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`).join('')
  return `From: ${id} <${id}@example.com>\r\nTo: me@example.com\r\nSubject: ${id}\r\nDate: ${date}\r\nMessage-ID: <${id}@x>\r\n${extra}\r\nBody`
}

function client() {
  const store = new Store(':memory:')
  const vault = { encrypt: (p: string) => new TextEncoder().encode(p), decrypt: (d: Uint8Array) => new TextDecoder().decode(d) }
  const mail = new Mail(store, vault, () => {})
  cleanup.push(() => mail.close())
  const add = async (protocol: AccountInput['protocol'], username: string, port: number) => {
    await mail.addAccount({ protocol, username, port, name: username, email: `${username}@example.com`, password: PASSWORD, host: '127.0.0.1', security: 'none' })
    await mail.syncAll()
  }
  /** Conversations as lists of subjects, newest first. */
  const threads = (limit = 100, search = '') => {
    const page = mail.messages({ view: 'inbox', search, limit, threads: true })
    return { more: page.more, list: [...Map.groupBy(page.messages, (m) => m.thread).values()].map((t) => t.map((m) => m.subject)) }
  }
  return { mail, store, add, threads }
}

/** Forgets the conversations, as if the mail was cached by a version without them. */
function unlink(store: Store): void {
  const { db } = store as unknown as { db: { exec(sql: string): void } }
  db.exec('UPDATE messages SET thread = NULL; DELETE FROM thread_ids')
}

const conversation = [
  mail('plan', 1), mail('other', 2), mail('re-plan', 3, { 'In-Reply-To': '<plan@x>' }),
  // Folded over two lines, as long headers are.
  mail('re-re-plan', 5, { References: '<plan@x>\r\n <re-plan@x>' }), mail('late', 4)
]

for (const protocol of ['imap', 'pop3'] as const) {
  test(`${protocol}: replies are grouped, also for mail cached before grouping existed`, async () => {
    const server = protocol === 'imap' ? await startServer('anna', conversation) : await startPop3('anna', conversation)
    cleanup.push(server.stop)
    const { mail: app, store, add, threads } = client()
    await add(protocol, 'anna', server.port)
    const expected = [['re-re-plan', 're-plan', 'plan'], ['late'], ['other']]
    assert.deepEqual(threads().list, expected)

    await app.setFlag([app.messages({ view: 'inbox', search: 'late', limit: 1 }).messages[0]!.id], 'seen', true)
    unlink(store)
    assert.equal(threads().list.length, 5)
    await app.syncAll()
    assert.deepEqual(threads().list, expected)
    assert.deepEqual(app.messages({ view: 'inbox', search: '', limit: 9 }).messages.filter((m) => m.seen).map((m) => m.subject), ['late'])
  })
}

test('replies find each other without the original, and a late link joins two conversations', async () => {
  const server = await startServer('anna', [
    mail('a', 1, { References: '<missing@x>' }), mail('b', 2, { 'In-Reply-To': '<missing@x>' }), mail('c', 3), mail('d', 4, { 'In-Reply-To': '<c@x>' })
  ])
  cleanup.push(server.stop)
  const { mail: app, add, threads } = client()
  await add('imap', 'anna', server.port)
  assert.deepEqual(threads().list, [['d', 'c'], ['b', 'a']])
  server.append(mail('e', 5, { References: '<missing@x> <d@x>' }))
  await app.syncAll()
  assert.deepEqual(threads().list, [['e', 'd', 'c', 'b', 'a']])
})

test('pages hold whole conversations, searches single messages, and accounts stay apart', async () => {
  const [a, b] = [await startServer('anna', conversation), await startServer('boris', [mail('plan', 9)])]
  cleanup.push(a.stop, b.stop)
  const { add, threads } = client()
  await add('imap', 'anna', a.port)
  await add('imap', 'boris', b.port)
  assert.deepEqual(threads(2), { more: true, list: [['plan'], ['re-re-plan', 're-plan', 'plan']] })
  assert.deepEqual(threads(4).more, false)
  assert.deepEqual(threads(2, 're-').list.flat(), ['re-re-plan', 're-plan'])
})

test('your own answers from Sent are part of the conversation, wherever they were sent from', async () => {
  const server = await startServer('anna', [mail('ask', 1), mail('other', 2), mail('self', 3)],
    [mail('answer', 4, { 'In-Reply-To': '<ask@x>' }), mail('unrelated', 5), mail('self', 3)])
  cleanup.push(server.stop)
  const { mail: app, add, threads } = client()
  await add('imap', 'anna', server.port)
  const page = () => app.messages({ view: 'inbox', search: '', limit: 10, threads: true }).messages
  // The answer brings its conversation to the top. Mail to yourself shows once, and mail nobody answered not at all.
  assert.deepEqual(threads().list, [['answer', 'ask'], ['self'], ['other']])
  assert.deepEqual(page().filter((m) => m.fromSent).map((m) => m.subject), ['answer'])
  assert.deepEqual([threads(1).list, threads(1).more], [[['answer', 'ask']], true])
  assert.deepEqual(threads(10, 'answer').list, [], 'searches stay within the folder')
  assert.ok(app.messages({ view: 'inbox', search: '', limit: 10 }).messages.every((m) => !m.fromSent))

  // Without the mail it answers, it is only in Sent, and is not listed in Trash either.
  const folder = (use: string) => app.state().folders.find((f) => f.specialUse === use)!.id
  await app.deleteMessages([page().find((m) => m.subject === 'ask')!.id], false)
  await app.sync(folder('\\Trash'))
  assert.deepEqual(threads().list, [['self'], ['other']])
  assert.deepEqual(app.messages({ view: folder('\\Trash'), search: '', limit: 10, threads: true }).messages.map((m) => m.subject), ['ask'])
  assert.equal(app.messages({ view: folder('\\Sent'), search: '', limit: 10, threads: true }).messages.length, 3)
})
