import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'
import { BrowserSignIn, GOOGLE } from '../src/main/browser-sign-in.ts'
import { Mail } from '../src/main/mail.ts'
import { Store } from '../src/main/store.ts'
import { raw, startServer } from './server.ts'
import { startSmtp } from './smtp-server.ts'

const cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

const EMAIL = 'anna@gmail.com'

/** Stands in for Google's token endpoint, and for the person using the browser. */
async function setup() {
  const imap = await startServer(EMAIL, [raw(1)])
  cleanup.push(imap.stop)
  const fake = {
    email: EMAIL, scope: 'openid https://mail.google.com/', accessToken: 'token-1', revoked: false,
    refreshes: 0, authorize: null as URLSearchParams | null,
    browse: (url: string): unknown => {
      const query = (fake.authorize = new URL(url).searchParams)
      return fetch(`${query.get('redirect_uri')}/?code=the-code&state=${query.get('state')}`)
    }
  }
  const endpoint = createServer(async (request, response) => {
    let text = ''
    for await (const chunk of request) text += chunk
    const form = new URLSearchParams(text)
    const send = (status: number, body: object) => response.writeHead(status, { Connection: 'close' }).end(JSON.stringify(body))
    assert.equal(form.get('client_secret'), 'client-secret')
    if (form.get('grant_type') === 'refresh_token') {
      fake.refreshes++
      if (fake.revoked) return send(400, { error: 'invalid_grant' })
      assert.match(form.get('refresh_token')!, /^refresh-/)
      return send(200, { access_token: fake.accessToken, expires_in: 3600 })
    }
    const challenge = createHash('sha256').update(form.get('code_verifier')!).digest('base64url')
    assert.equal(challenge, fake.authorize!.get('code_challenge'))
    assert.equal(form.get('redirect_uri'), fake.authorize!.get('redirect_uri'))
    const claims = Buffer.from(JSON.stringify({ email: fake.email, name: 'Анна Петрова' })).toString('base64url')
    send(200, { access_token: 'x', expires_in: 3600, refresh_token: 'refresh-1', scope: fake.scope, id_token: `h.${claims}.s` })
  })
  await new Promise<void>((resolve) => endpoint.listen(0, '127.0.0.1', resolve))
  cleanup.push(() => endpoint.close())
  const google = new BrowserSignIn({
    ...GOOGLE,
    clientId: 'client-id', clientSecret: 'client-secret', authorizeUrl: 'https://accounts.example/auth',
    tokenUrl: `http://127.0.0.1:${(endpoint.address() as AddressInfo).port}/`,
    imap: { host: '127.0.0.1', port: imap.port, security: 'none' }
  }, (url) => fake.browse(url))
  const store = new Store(':memory:')
  const vault = { encrypt: (p: string) => new TextEncoder().encode(p), decrypt: (d: Uint8Array) => new TextDecoder().decode(d) }
  const mail = new Mail(store, vault, () => {}, { google })
  cleanup.push(() => mail.close())
  return { fake, imap, mail }
}

test('signing in adds the account with the name from Google and downloads its mail', async () => {
  const { fake, mail } = await setup()
  const account = await mail.signInWith('google', 'typed@example.com')
  assert.deepEqual([account.email, account.name, account.auth], [EMAIL, 'Анна Петрова', 'google'])
  assert.equal(fake.authorize!.get('login_hint'), 'typed@example.com')
  await mail.syncAll()
  assert.equal(mail.messages({ view: 'inbox', search: '', limit: 10 }).messages.length, 1)
  await assert.rejects(mail.signInWith('google', EMAIL), /already added/)
})

test('an access token the server no longer accepts is replaced', async () => {
  const { fake, imap, mail } = await setup()
  const { id } = await mail.signInWith('google', EMAIL)
  await mail.syncAll()
  // Drop the connection but keep the cached token.
  imap.setToken('token-2')
  fake.accessToken = 'token-2'
  const connection = (mail as any).connections.get(id)
  ;(await connection.client).close()
  await mail.syncAll()
  await mail.syncAll()
  assert.equal(mail.state().status[id]!.error, null)
})

test('sending signs in with a renewed access token', async () => {
  const { mail, fake } = await setup()
  const { id, email } = await mail.signInWith('google', EMAIL)
  await mail.syncAll()
  const smtp = await startSmtp(EMAIL)
  cleanup.push(smtp.stop)
  mail.setPreferences(id, { outgoing: { host: '127.0.0.1', port: smtp.port, security: 'none' } })
  const send = () => mail.send({ accountId: id, to: 'b@example.com', cc: '', bcc: '', replyTo: '', subject: 'x', html: 'x', text: 'x', attachments: [], inReplyTo: null, references: [] })
  await send()
  assert.equal(smtp.deliveries[0]!.from, email)
  smtp.state.token = 'other'
  await assert.rejects(send(), /Google did not allow/)
  fake.accessToken = 'other'
  const before = fake.refreshes
  await send()
  assert.deepEqual([smtp.deliveries.length, fake.refreshes > before], [2, true])
})

test('a withdrawn sign-in is reported, and signing in again repairs the account', async () => {
  const { fake, mail } = await setup()
  const { id } = await mail.signInWith('google', EMAIL)
  await mail.syncAll()
  fake.revoked = true
  mail.close()
  await mail.syncAll()
  assert.match(mail.state().status[id]!.error!, /sign in again/)

  fake.revoked = false
  fake.email = 'other@gmail.com'
  await assert.rejects(mail.signInWith('google', EMAIL, id), /signed in as other@gmail\.com/)
  fake.email = EMAIL
  await mail.signInWith('google', EMAIL, id)
  await mail.syncAll()
  assert.equal(mail.state().status[id]!.error, null)
  assert.equal(mail.state().accounts.length, 1)
})

test('declined, incomplete, cancelled and forged sign-ins add nothing', async () => {
  const { fake, mail } = await setup()
  const complete = fake.browse
  fake.browse = (url) => {
    const query = new URL(url).searchParams
    return fetch(`${query.get('redirect_uri')}/?error=access_denied&state=${query.get('state')}`)
  }
  await assert.rejects(mail.signInWith('google', EMAIL), /declined/)

  let forged: number | undefined
  fake.browse = async (url) => {
    forged = (await fetch(`${new URL(url).searchParams.get('redirect_uri')}/?code=evil&state=wrong`)).status
    mail.cancelSignIn()
  }
  await assert.rejects(mail.signInWith('google', EMAIL), /cancelled/)
  assert.equal(forged, 404)

  fake.browse = complete
  fake.scope = 'openid'
  await assert.rejects(mail.signInWith('google', EMAIL), /without permission to read mail/)
  assert.equal(mail.state().accounts.length, 0)
})

test('a database from the first version keeps its accounts', () => {
  const folder = mkdtempSync(join(tmpdir(), 'mail-test-'))
  cleanup.push(() => rmSync(folder, { recursive: true }))
  const file = join(folder, 'mail.db')
  const vaultless = new Store(file)
  vaultless.addAccount({ protocol: 'imap', name: 'Old', email: 'a@b.c', host: 'h', port: 1, security: 'tls', username: 'a' }, new Uint8Array([1]))
  vaultless.close()
  const db = new DatabaseSync(file)
  db.exec('DROP TABLE rule_queue; DROP TABLE rule_log; DROP TABLE rules; ALTER TABLE accounts DROP COLUMN ai_rules; ALTER TABLE accounts DROP COLUMN count_unread; ALTER TABLE folders DROP COLUMN last_uid; ALTER TABLE folders DROP COLUMN local; DROP TABLE local_mail; DROP TABLE thread_ids; DROP INDEX messages_by_thread; ALTER TABLE messages DROP COLUMN thread; ALTER TABLE messages DROP COLUMN uidl; ALTER TABLE accounts DROP COLUMN protocol; ALTER TABLE accounts DROP COLUMN own_show_images; ALTER TABLE accounts DROP COLUMN own_show_images_in_junk; ALTER TABLE accounts DROP COLUMN own_check_seconds; ALTER TABLE accounts DROP COLUMN own_summaries; DROP TABLE ai; DROP TABLE summaries; DROP TABLE defaults; DROP TABLE tags; DROP TABLE local_tags; DROP TABLE contacts; DROP TABLE shared_contacts; DROP TABLE drafts; ALTER TABLE accounts DROP COLUMN position; DROP TABLE remembered; ALTER TABLE accounts DROP COLUMN outgoing_json; ALTER TABLE messages DROP COLUMN reply_json; ALTER TABLE messages DROP COLUMN keywords; ALTER TABLE accounts DROP COLUMN auth; PRAGMA user_version = 1')
  db.close()
  const store = new Store(file)
  assert.deepEqual(store.accounts().map((a) => [a.name, a.auth, a.showImages, a.showImagesInJunk, a.checkSeconds]), [['Old', 'password', true, false, 120]])
  store.close()
})
