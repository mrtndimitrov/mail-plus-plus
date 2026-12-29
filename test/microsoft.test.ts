import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, test } from 'node:test'
import { BrowserSignIn, MICROSOFT } from '../src/main/browser-sign-in.ts'
import { discoverOutgoing } from '../src/main/discover.ts'
import { describeError, describeSendError } from '../src/main/errors.ts'
import { Mail } from '../src/main/mail.ts'
import { Store } from '../src/main/store.ts'
import { providerOf } from '../src/shared/providers.ts'
import { raw, startServer } from './server.ts'
import { startSmtp } from './smtp-server.ts'

const cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

const EMAIL = 'anna@live.com'

/** Stands in for Microsoft, which replaces the refresh token at every use. */
async function setup(claims: object = { email: EMAIL, preferred_username: EMAIL, name: 'Анна Петрова' }) {
  const imap = await startServer(EMAIL, [raw(1)])
  cleanup.push(imap.stop)
  const fake = { valid: 'refresh-0', count: 0, authorize: null as URLSearchParams | null, accessToken: 'token-1' }
  const endpoint = createServer(async (request, response) => {
    let text = ''
    for await (const chunk of request) text += chunk
    const form = new URLSearchParams(text)
    const send = (status: number, body: object) => response.writeHead(status, { Connection: 'close' }).end(JSON.stringify(body))
    assert.deepEqual([form.get('client_id'), form.has('client_secret')], ['client-id', false])
    // Stricter than Microsoft, so that using an old one shows.
    if (form.get('grant_type') === 'refresh_token' && form.get('refresh_token') !== fake.valid) return send(400, { error: 'invalid_grant' })
    fake.valid = `refresh-${++fake.count}`
    send(200, {
      access_token: fake.accessToken, expires_in: 3600, refresh_token: fake.valid, scope: 'https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send',
      id_token: `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`
    })
  })
  await new Promise<void>((resolve) => endpoint.listen(0, '127.0.0.1', resolve))
  cleanup.push(() => endpoint.close())
  const microsoft = new BrowserSignIn({
    ...MICROSOFT, clientId: 'client-id', tokenUrl: `http://127.0.0.1:${(endpoint.address() as AddressInfo).port}/`,
    imap: { host: '127.0.0.1', port: imap.port, security: 'none' }
  }, (url) => {
    const query = (fake.authorize = new URL(url).searchParams)
    return fetch(`${query.get('redirect_uri')}/?code=the-code&state=${query.get('state')}`)
  })
  const store = new Store(':memory:')
  const vault = { encrypt: (p: string) => new TextEncoder().encode(p), decrypt: (d: Uint8Array) => new TextDecoder().decode(d) }
  const mail = new Mail(store, vault, () => {}, { microsoft })
  cleanup.push(() => mail.close())
  return { fake, store, mail, saved: (id: number) => vault.decrypt(store.secret(id)) }
}

test('signing in with Microsoft adds the account, and every new refresh token is kept', async () => {
  const { fake, mail, saved } = await setup()
  const account = await mail.signInWith('microsoft', EMAIL)
  assert.deepEqual([account.email, account.name, account.auth], [EMAIL, 'Анна Петрова', 'microsoft'])
  assert.match(fake.authorize!.get('redirect_uri')!, /^http:\/\/localhost:\d+$/)
  assert.match(fake.authorize!.get('scope')!, /offline_access/)
  await mail.syncAll()
  assert.equal(mail.messages({ view: 'inbox', search: '', limit: 10 }).messages.length, 1)
  assert.equal(saved(account.id), fake.valid)

  // As after a restart, when only the saved one is left.
  mail.close()
  await mail.syncAll()
  assert.equal(mail.state().status[account.id]!.error, null)
  assert.equal(saved(account.id), fake.valid)

  const before = fake.count
  await mail.signInWith('microsoft', EMAIL, account.id)
  await mail.syncAll()
  assert.ok(fake.count > before)
  assert.equal(saved(account.id), fake.valid)
  assert.equal(mail.state().accounts.length, 1)
})

test('mail is sent with the Microsoft sign-in', async () => {
  const { mail } = await setup()
  const { id } = await mail.signInWith('microsoft', EMAIL)
  await mail.syncAll()
  const smtp = await startSmtp(EMAIL)
  cleanup.push(smtp.stop)
  mail.setPreferences(id, { outgoing: { host: '127.0.0.1', port: smtp.port, security: 'none' } })
  await mail.send({ accountId: id, to: 'b@example.com', cc: '', bcc: '', replyTo: '', subject: 'x', html: 'x', text: 'x', attachments: [], inReplyTo: null, references: [] })
  assert.equal(smtp.deliveries[0]!.from, EMAIL)
})

test('a work account signs in to the server with its own user name', async () => {
  const { store, mail } = await setup({ email: 'anna.petrova@company.example', preferred_username: EMAIL, name: 'Anna' })
  await mail.signInWith('microsoft', 'anna.petrova@company.example')
  assert.deepEqual(store.accounts().map((a) => [a.email, a.username]), [['anna.petrova@company.example', EMAIL]])
})

test('Microsoft servers are recognized and their refusals explained', async () => {
  assert.deepEqual(['outlook.office365.com', 'imap-mail.outlook.com', 'imap.gmail.com', 'notoutlook.com', 'mail.example.com'].map(providerOf), ['microsoft', 'microsoft', 'google', null, null])
  assert.equal((await discoverOutgoing(EMAIL, 'outlook.office365.com'))!.host, 'smtp-mail.outlook.com')
  assert.equal((await discoverOutgoing('a@company.example', 'outlook.office365.com'))!.host, 'smtp.office365.com')
  const account = { host: 'outlook.office365.com', auth: 'microsoft' as const }
  for (const error of [{ authenticationFailed: true }, { responseText: 'User is authenticated but not connected.' }]) assert.match(describeError(error, account), /allow IMAP/)
  assert.match(describeSendError({ code: 'EAUTH', response: '535 5.7.139 Authentication unsuccessful, SmtpClientAuthentication is disabled for the Mailbox.' }, 'smtp-mail.outlook.com', 'microsoft'), /turned off sending/)
})
