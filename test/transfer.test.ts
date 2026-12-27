import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import type { RuleInput } from '../src/shared/types.ts'
import { Mail } from '../src/main/mail.ts'
import { Services } from '../src/main/services.ts'
import { Store } from '../src/main/store.ts'
import { seal, Transfer, unseal } from '../src/main/transfer.ts'
import { PASSWORD, raw, startServer } from './server.ts'

const cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

const RULE: RuleInput = { id: null, shared: false, enabled: true, text: '', about: '', from: '', words: 'invoice', subjectWords: '', textWords: '', tags: [], important: false, read: false, move: null }

/** A copy of the app on a computer of its own, whose stored passwords no other can read. */
function computer(name: string) {
  const store = new Store(':memory:')
  const vault = {
    encrypt: (p: string) => new TextEncoder().encode(name + p),
    decrypt: (d: Uint8Array) => {
      const text = new TextDecoder().decode(d)
      if (!text.startsWith(name)) throw new Error('Not from here')
      return text.slice(name.length)
    }
  }
  const mail = new Mail(store, vault, () => {})
  cleanup.push(() => mail.close())
  const services = new Services(store, vault, { openBrowser: () => {} })
  return { store, vault, mail, services, transfer: new Transfer(store, vault, mail, services) }
}

test('everything that is set up moves to another computer, once', async () => {
  const server = await startServer('anna', [raw(1, 'Hello')])
  cleanup.push(server.stop)
  const [a, b] = [computer('A:'), computer('B:')]
  const account = await a.mail.addAccount({ name: 'Anna', email: 'anna@example.com', username: 'anna', password: PASSWORD, protocol: 'imap', host: '127.0.0.1', port: server.port, security: 'none' })
  await a.mail.syncAll()
  a.mail.setPreferences(account.id, { name: 'Work', ai: 'claude', outgoing: { host: 'smtp.example.com', port: 465, security: 'tls' } as never })
  a.mail.setDefaults({ showImages: false, showImagesInJunk: false, checkSeconds: 45, ai: 'vllm' })
  a.services.change({ settings: { ...a.services.settings(), language: 'Bulgarian' }, keys: { claude: 'claude-key' } })
  a.services.change({ settings: a.services.settings(), keys: {} })
  a.store.setAiValue('chatgpt-account', a.vault.encrypt('{"refreshToken":"ROTATES"}'))
  a.mail.setTags([...a.store.tags(), { id: null, name: 'Фактури', color: '#123456' }])
  const tag = a.store.tags().at(-1)!
  a.store.saveRule(account.id, { ...RULE, tags: [tag.id, 1] })
  a.store.saveRule(null, { ...RULE, words: 'second', read: true })
  a.store.setAiRules(account.id, true)
  a.mail.saveContact(account.id, { name: 'Eva', address: 'eva@example.com' }, null)
  a.mail.shareContact(account.id, 'eva@example.com', true)

  const file = await a.transfer.export('long enough')
  for (const secret of [PASSWORD, 'claude-key', 'anna', 'Work', 'eva@']) assert.ok(!file.includes(secret) && !file.includes(Buffer.from(secret).toString('base64').slice(0, -3)))
  assert.ok(!(await unseal(file, 'long enough')).includes('ROTATES'))

  // This one already has other tags and an account of its own.
  b.mail.setTags([{ id: null, name: 'Mine', color: '#000000' }, ...b.store.tags()])
  await assert.rejects(b.transfer.import(file, 'wrong password'), /password is wrong/)
  assert.equal(b.store.accounts().length, 0)
  const result = await b.transfer.import(file, 'long enough')
  assert.match(result.summary, /^1 account added, 2 rules added\./)
  const [moved] = b.store.accounts()
  const { id: _a, color: _c, ...before } = a.store.account(account.id)!
  const { id: _b, color: _d, ...after } = moved!
  assert.deepEqual(after, before)
  assert.deepEqual(b.store.defaults(), a.store.defaults())
  assert.deepEqual([b.services.settings().language, b.services.keys().claude], ['Bulgarian', 'claude-key'])
  assert.deepEqual(b.store.tags().map((t) => t.name), ['Mine', ...a.store.tags().map((t) => t.name)])
  const rules = b.store.rules(moved!.id)
  assert.deepEqual(rules.map((r) => [r.words, r.shared, r.tags.map((id) => b.store.tags().find((t) => t.id === id)!.name).sort()]), [['invoice', false, ['Urgent', 'Фактури']], ['second', true, []]])
  assert.deepEqual(b.mail.contacts(moved!.id).map((c) => [c.address, c.shared]).filter(([, shared]) => shared), [['eva@example.com', true]])

  // The password works there.
  await b.mail.syncAll()
  assert.deepEqual(b.mail.state().status[moved!.id], { syncing: false, error: null })
  assert.equal(b.mail.messages({ view: 'inbox', search: '', limit: 5 }).messages.length, 1)

  // A second time changes nothing, and keeps the mail.
  assert.match((await b.transfer.import(file, 'long enough')).summary, /^1 account updated\./)
  assert.deepEqual([b.store.accounts().length, b.store.rules(moved!.id).length, b.store.tags().length], [1, 2, 7])
  assert.equal(b.mail.messages({ view: 'inbox', search: '', limit: 5 }).messages.length, 1)
})

test('an exported file shows changes, and a broken one leaves everything as it was', async () => {
  const { transfer, store } = computer('A:')
  await assert.rejects(transfer.export('short'), /at least 8/)
  await assert.rejects(transfer.import('hello', 'long enough'), /no exported mail settings/)
  await assert.rejects(transfer.import('{"format":"mail-settings","version":9}', 'long enough'), /newer version/)
  const sealed = JSON.parse(await seal('{}', 'long enough'))
  await assert.rejects(unseal(JSON.stringify({ ...sealed, data: Buffer.from('[]').toString('base64') }), 'long enough'), /damaged/)
  const good = JSON.parse(await unseal(await transfer.export('long enough'), 'long enough'))
  good.defaults.checkSeconds = 77
  good.rules = [{ account: null, rule: null, tags: [] }]
  await assert.rejects(transfer.import(await seal(JSON.stringify(good), 'long enough'), 'long enough'))
  assert.equal(store.defaults().checkSeconds, 120)
})
