import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { simpleParser } from 'mailparser'
import { parseOutgoing } from '../src/main/discover.ts'
import { Mail } from '../src/main/mail.ts'
import { readRecipients } from '../src/main/smtp.ts'
import { Store } from '../src/main/store.ts'
import { addressLine, composeSubject, findContacts, parseMailto, recipientAt, replyRecipients, suggestContacts } from '../src/shared/compose.ts'
import type { AccountInput, Draft, OutgoingMessage } from '../src/shared/types.ts'
import { startPop3 } from './pop3-server.ts'
import { PASSWORD, raw, startServer } from './server.ts'
import { startSmtp } from './smtp-server.ts'

const cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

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

async function setup(incoming: string[] = [raw(1)], smtpOptions = {}) {
  const imap = await startServer('anna', incoming)
  const smtp = await startSmtp('anna', smtpOptions)
  cleanup.push(imap.stop, smtp.stop)
  const c = client()
  await c.add('imap', 'anna', imap.port)
  const account = c.mail.state().accounts[0]!
  c.mail.setPreferences(account.id, { outgoing: { host: '127.0.0.1', port: smtp.port, security: 'none' } })
  const letter = (change: Partial<OutgoingMessage> = {}): OutgoingMessage => ({
    accountId: account.id, to: 'boris@example.com', cc: '', bcc: '', replyTo: '', subject: 'Hello', html: '<b>Hi</b>', text: 'Hi',
    attachments: [], inReplyTo: null, references: [], ...change
  })
  return { ...c, imap, smtp, letter, sentCopies: () => imap.folder('Sent').messages.map((m: { raw: string }) => m.raw.toString()) }
}

test('a message goes to everyone, keeps Bcc secret and leaves a copy in Sent', async () => {
  const { mail, smtp, letter, sentCopies, folder, list } = await setup()
  const png = 'iVBORw0KGgo='
  assert.deepEqual(await mail.send(letter({
    to: 'Борис Иванов <boris@example.com>; "Petrova, Maria" <maria@example.com>', cc: 'eva@example.com', bcc: 'secret@example.com, boris@example.com',
    subject: 'Среща', html: `<p>Здравей</p><img src="data:image/png;base64,${png}">`, text: 'Здравей',
    attachments: [{ filename: 'отчет.txt', content: new TextEncoder().encode('the report') }]
  })), [])
  const [delivery] = smtp.deliveries
  assert.deepEqual([delivery!.from, delivery!.to.sort()], ['anna@example.com', ['boris@example.com', 'eva@example.com', 'maria@example.com', 'secret@example.com']])
  assert.doesNotMatch(delivery!.raw, /secret@|^bcc:/im)
  const parsed = await simpleParser(delivery!.raw)
  assert.deepEqual([parsed.subject, parsed.text?.trim(), parsed.from?.text], ['Среща', 'Здравей', '"anna" <anna@example.com>'])
  assert.deepEqual([parsed.to].flat().flatMap((t) => t!.value.map((v) => v.name)), ['Борис Иванов', 'Petrova, Maria'])
  assert.deepEqual(parsed.attachments.map((a) => [a.contentType, !!a.related]), [['image/png', true], ['text/plain', false]])
  assert.deepEqual([parsed.attachments[1]!.filename, parsed.attachments[1]!.content.toString()], ['отчет.txt', 'the report'])

  const [copy] = sentCopies()
  assert.match(copy!, /^Bcc: secret@example\.com/im)
  assert.equal((await simpleParser(copy!)).messageId, parsed.messageId)
  await mail.sync(folder('Sent').id)
  assert.deepEqual(list(folder('Sent').id).map((m) => [m.subject, m.seen]), [['Среща', true]])
})

test('answers use the address the sender asked for and join the conversation, forwards take attachments along', async () => {
  const original = ['From: Shop <noreply@example.com>', 'Reply-To: Help <help@example.com>', 'To: anna@example.com, Vera <vera@example.com>', 'Subject: Offer',
    'Message-ID: <2@x>', 'References: <0@x> <1@x>', 'Date: Thu, 1 Jan 2026 10:00:00 +0000', 'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary=b', '',
    '--b', 'Content-Type: text/plain', '', 'The offer', '--b', 'Content-Type: text/plain; name=price.txt', 'Content-Disposition: attachment; filename=price.txt', '', '100', '--b--', ''].join('\r\n')
  const { mail, smtp, letter, list, folder } = await setup([original])
  const id = list()[0]!.id
  const source = await mail.replySource(id)
  assert.deepEqual([source.replyTo, source.messageId, source.references], [[{ name: 'Help', address: 'help@example.com' }], '<2@x>', ['<0@x>', '<1@x>']])
  assert.deepEqual(replyRecipients(source.message, source.replyTo, 'Anna@example.com', true),
    { to: [{ name: 'Help', address: 'help@example.com' }], cc: [{ name: 'Vera', address: 'vera@example.com' }] })

  await mail.send(letter({ inReplyTo: source.messageId, references: [...source.references, source.messageId!] }))
  const reply = await simpleParser(smtp.deliveries[0]!.raw)
  assert.deepEqual([reply.inReplyTo, reply.references], ['<2@x>', ['<0@x>', '<1@x>', '<2@x>']])
  await mail.sync(folder('Sent').id)
  assert.equal(list(folder('Sent').id)[0]!.thread, list()[0]!.thread)

  await mail.send(letter({ attachments: [{ messageId: id, index: 0, filename: 'price.txt', size: 1 }] }))
  const forward = await simpleParser(smtp.deliveries[1]!.raw)
  assert.deepEqual(forward.attachments.map((a) => [a.filename, a.content.toString().trim()]), [['price.txt', '100']])
})

test('nothing is sent when it cannot go out as asked, and the reason is given', async () => {
  const { mail, smtp, letter, sentCopies } = await setup()
  await assert.rejects(mail.send(letter({ to: ' ' })), /at least one recipient/)
  await assert.rejects(mail.send(letter({ to: 'boris@example.com, maria' })), /“maria” is not a complete/)
  await assert.rejects(mail.send(letter({ to: 'no-one@example.com' })), /did not accept the message.*No such user/)
  smtp.state.refuse = 'Message too big'
  await assert.rejects(mail.send(letter()), /did not accept the message.*Message too big/)
  smtp.state.refuse = ''
  const { id, outgoing } = mail.state().accounts[0]!
  mail.setPreferences(id, { outgoing: { ...outgoing!, security: 'starttls' } })
  await assert.rejects(mail.send(letter()), /secure connection/)
  mail.setPreferences(id, { outgoing: { ...outgoing!, port: 1 } })
  await assert.rejects(mail.send(letter()), /refused the connection/)
  assert.throws(() => mail.setPreferences(id, { outgoing: { ...outgoing!, port: 0 } }), /port/)
  assert.deepEqual([smtp.deliveries.length, sentCopies().length], [0, 0])
})

test('a wrong password is explained', async () => {
  const other = await startSmtp('someone-else')
  cleanup.push(other.stop)
  const { mail, letter } = await setup()
  const { id, outgoing } = mail.state().accounts[0]!
  mail.setPreferences(id, { outgoing: { ...outgoing!, port: other.port } })
  await assert.rejects(mail.send(letter()), /rejected the username or password/)
})

test('trouble after sending is reported without failing, so nothing is sent twice', async () => {
  const { mail, smtp, imap, letter } = await setup()
  assert.match((await mail.send(letter({ cc: 'no-one@example.com' })))[0]!, /did not accept no-one@example\.com/)
  await imap.stop()
  mail.close()
  const problems = await mail.send(letter())
  assert.match(problems[0]!, /No copy was saved/)
  assert.equal(smtp.deliveries.length, 2)
})

test('POP3 accounts keep what they send on this computer only', async () => {
  const [pop, smtp] = [await startPop3('vera', [raw(1)]), await startSmtp('vera')]
  cleanup.push(pop.stop, smtp.stop)
  const { mail, add } = client()
  await add('pop3', 'vera', pop.port)
  const { id } = mail.state().accounts[0]!
  mail.setPreferences(id, { outgoing: { host: '127.0.0.1', port: smtp.port, security: 'none' } })
  const sent = () => mail.state().folders.find((f) => f.specialUse === '\\Sent')!
  const send = (subject: string) => mail.send({ accountId: id, to: 'a@example.com', cc: '', bcc: 'b@example.com', replyTo: '', subject, html: '<p>Здравей</p>', text: 'Здравей', attachments: [{ filename: 'a.txt', content: Buffer.from('file') }], inReplyTo: null, references: [] })
  assert.deepEqual([sent().local, await send('One'), await send('Two'), smtp.deliveries.length], [true, [], [], 2])
  const list = () => mail.messages({ view: sent().id, search: '', limit: 10 }).messages
  await mail.syncAll()
  await mail.sync(sent().id)
  assert.deepEqual(list().map((m) => [m.subject, m.seen, m.hasAttachments]).sort(), [['One', true, true], ['Two', true, true]])
  assert.equal(await mail.loadOlder(sent().id), false)

  // Everything works without the server, as this is the only copy.
  await pop.stop()
  const [first, second] = list()
  assert.match((await mail.message(first!.id)).html!, /Здравей/)
  assert.equal((await mail.attachment(first!.id, 0)).toString(), 'file')
  await mail.setFlag([first!.id], 'flagged', true)
  await assert.rejects(mail.moveMessages([mail.messages({ view: 'inbox', search: '', limit: 1 }).messages[0]!.id], sent().id), /only on this computer/)
  await assert.rejects(mail.deleteMessages([second!.id], false), /only be deleted permanently/)
  await mail.deleteMessages([second!.id], true)
  assert.deepEqual(list().map((m) => [m.id, m.flagged]), [[first!.id, true]])

  // Another server, with a Sent folder of its own, must not cost the only copy.
  const imap = await startServer('vera', [raw(5)], [raw(6)])
  cleanup.push(imap.stop)
  await mail.updateAccount(id, { protocol: 'imap', name: 'Vera', email: 'vera@example.com', username: 'vera', password: '', host: '127.0.0.1', port: imap.port, security: 'none' })
  await mail.syncAll()
  assert.deepEqual(mail.state().folders.filter((f) => f.specialUse === '\\Sent').map((f) => f.local), [false, true])
  const kept = mail.state().folders.find((f) => f.local)!
  assert.equal((await mail.message(mail.messages({ view: kept.id, search: '', limit: 10 }).messages[0]!.id)).subject, first!.subject)
  await assert.rejects(mail.deleteMessages([first!.id], false), /only be deleted permanently/, 'the Trash on the server cannot take it')
})

test('recipients, subjects and mailto links are read and written as people do', () => {
  assert.deepEqual(readRecipients('"Ivanov; Boris" <b@x.bg>;c@x.bg\n Мария <m@x.bg>,').map((a) => [a.name, a.address]),
    [['Ivanov; Boris', 'b@x.bg'], ['', 'c@x.bg'], ['Мария', 'm@x.bg']])
  for (const bad of ['a@b', 'a b@x.bg c', 'x@y@z.bg', '<>']) assert.throws(() => readRecipients(bad), /not a complete/, bad)
  const people = [{ name: 'Ivanov, "Bo"', address: 'b@x.bg' }, { name: 'Мария П.', address: 'm@x.bg' }, { name: '', address: 'c@x.bg' }]
  assert.deepEqual(readRecipients(addressLine(people)), people)
  assert.deepEqual([composeSubject('Hi', 'reply'), composeSubject('RE: Hi', 'replyAll'), composeSubject('Отг: Hi', 'reply'), composeSubject('Re: Hi', 'forward')],
    ['Re: Hi', 'RE: Hi', 'Отг: Hi', 'Fwd: Re: Hi'])
  assert.deepEqual(parseMailto('mailto:a+b@x.bg?subject=A%20%26%20B&bcc=spy@x.bg&body=100%'), { to: 'a+b@x.bg', subject: 'A & B', text: '100%' })
  // Answering your own message goes on with the people it was for.
  const [me, bo] = [{ name: '', address: 'me@x.bg' }, { name: '', address: 'bo@x.bg' }]
  assert.deepEqual(replyRecipients({ from: me, to: [bo], cc: [] }, [], 'me@x.bg', false).to, [bo])
  assert.deepEqual(parseOutgoing('<outgoingServer type="smtp"><hostname>smtp.%EMAILDOMAIN%</hostname><port>465</port><socketType>SSL</socketType></outgoingServer>', 'a@x.bg'),
    { host: 'smtp.x.bg', port: 465, security: 'tls' })
})

test('each account collects its own contacts from its mail, and they can be changed', async () => {
  const from = (who: string, n: number) => raw(n).replace(/From: .*/, `From: ${who}`)
  const imap = await startServer('anna', [from('Boris <Boris@x.bg>', 1), from('Maria <maria@x.bg>', 2), from('Shop <no-reply@x.bg>', 3), from('Me <anna@example.com>', 4), from('Bobby <boris@x.bg>', 5)],
    [raw(6).replace('To: me@example.com', 'To: Eva <eva@x.bg>')], [], [from('Spam <spam@x.bg>', 7)])
  const [smtp, pop] = [await startSmtp('anna'), await startPop3('vera', [from('Petar <petar@x.bg>', 1)])]
  cleanup.push(imap.stop, smtp.stop, pop.stop)
  const { mail, add, folder } = client()
  await add('imap', 'anna', imap.port)
  const { id } = mail.state().accounts[0]!
  await mail.sync(folder('Sent').id)
  await mail.sync(folder('Junk').id)
  await add('pop3', 'vera', pop.port)
  const list = (account = id) => mail.contacts(account).map((c) => `${c.name} ${c.address}`)
  assert.deepEqual(list(), ['Eva eva@x.bg', 'Bobby boris@x.bg', 'Maria maria@x.bg'])
  assert.deepEqual(list(mail.state().accounts[1]!.id), ['Petar petar@x.bg'])

  // Your own changes win over later mail.
  mail.saveContact(id, { name: 'Boss', address: 'Boris@x.bg' }, 'boris@x.bg')
  mail.removeContact(id, 'maria@x.bg')
  imap.append(from('Boris I. <boris@x.bg>', 8))
  imap.append(from('Maria <maria@x.bg>', 9))
  await mail.syncAll()
  assert.deepEqual(list(), ['Eva eva@x.bg', 'Boss boris@x.bg'])
  mail.saveContact(id, { name: 'Eva P.', address: 'eva@y.bg' }, 'eva@x.bg')
  assert.deepEqual(list().sort(), ['Boss boris@x.bg', 'Eva P. eva@y.bg'])
  assert.throws(() => mail.saveContact(id, { name: '', address: 'boris@x.bg' }, null), /already/)
  assert.throws(() => mail.saveContact(id, { name: 'X', address: 'x' }, null), /full email/)

  // Writing to someone adds them, also when they were removed.
  mail.setPreferences(id, { outgoing: { host: '127.0.0.1', port: smtp.port, security: 'none' } })
  await mail.send({ accountId: id, to: 'maria@x.bg, New <new@x.bg>, no-one@x.bg', cc: '', bcc: '', replyTo: 'Office <office@x.bg>', subject: '', html: 'x', text: 'x', attachments: [], inReplyTo: null, references: [] })
  assert.deepEqual(list().slice(0, 2).sort(), ['Maria maria@x.bg', 'New new@x.bg'])
  assert.ok(!list().some((c) => c.includes('no-one')))
  assert.match(smtp.deliveries[0]!.raw, /^Reply-To: Office <office@x\.bg>/m)
})

test('suggestions match the recipient being typed', () => {
  const people = [{ name: 'Мария Петрова', address: 'mp@x.bg' }, { name: 'Boris Ivanov', address: 'boris@x.bg' }, { name: '', address: 'info@boria.bg' }]
  const found = (text: string) => findContacts(people, text).map((c) => c.address)
  assert.deepEqual([found('петр'), found('bor'), found('iv bor'), found('oris'), found('')], [['mp@x.bg'], ['boris@x.bg', 'info@boria.bg'], ['boris@x.bg'], [], people.map((p) => p.address)])
  const line = '"Doe, Jo" <jo@x.bg>, bor, mp@x.bg'
  assert.deepEqual(recipientAt(line, 24), { start: 20, end: 24, text: 'bor' })
  assert.equal(recipientAt(line, 3).text, '"Doe, Jo" <jo@x.bg>')
  assert.deepEqual([suggestContacts(people, 'bor', 'bor').length, suggestContacts(people, 'bor', 'boris@x.bg, bor').length, suggestContacts(people, '', '').length], [2, 1, 0])
})

test('a contact can be shared by all accounts', async () => {
  const from = (who: string, n: number) => raw(n).replace(/From: .*/, `From: ${who}`)
  const [one, two] = [await startServer('anna', [from('Boris <boris@x.bg>', 1), from('Maria <maria@x.bg>', 2)]), await startServer('vera', [from('B. <boris@x.bg>', 1)])]
  cleanup.push(one.stop, two.stop)
  const { mail, add } = client()
  await add('imap', 'anna', one.port)
  await add('imap', 'vera', two.port)
  const [a, b] = mail.state().accounts.map((x) => x.id) as [number, number]
  const list = (id: number) => mail.contacts(id).map((c) => `${c.name} ${c.address}${c.shared ? ' *' : ''}`).sort()
  mail.shareContact(a, 'maria@x.bg', true)
  mail.shareContact(a, 'boris@x.bg', true)
  assert.deepEqual([list(a), list(b)], Array(2).fill(['Boris boris@x.bg *', 'Maria maria@x.bg *']))

  // Changes count for every account, whichever one they are made in.
  mail.saveContact(b, { name: 'Mimi', address: 'mimi@x.bg' }, 'maria@x.bg')
  assert.deepEqual([list(a), list(b)], Array(2).fill(['Boris boris@x.bg *', 'Mimi mimi@x.bg *']))
  assert.throws(() => mail.saveContact(b, { name: '', address: 'boris@x.bg' }, null), /already/)

  // Then it stays where it was unshared, and where its mail had put it.
  mail.shareContact(b, 'mimi@x.bg', false)
  mail.shareContact(a, 'boris@x.bg', false)
  assert.deepEqual([list(a), list(b)], [['Boris boris@x.bg'], ['B. boris@x.bg', 'Mimi mimi@x.bg']])

  mail.shareContact(a, 'boris@x.bg', true)
  mail.removeContact(b, 'boris@x.bg')
  two.append(from('Boris <boris@x.bg>', 3))
  await mail.syncAll()
  assert.deepEqual([list(a), list(b)], [[], ['Mimi mimi@x.bg']])

  mail.shareContact(b, 'mimi@x.bg', true)
  await mail.removeAccount(b)
  assert.deepEqual(list(a), ['Mimi mimi@x.bg *'])
})

test('a draft is saved on the server, replaced by its next version and gone once sent', async () => {
  const imap = await startServer('anna', [raw(1)], [], ['UIDPLUS'], [], [])
  const smtp = await startSmtp('anna')
  cleanup.push(imap.stop, smtp.stop)
  const { mail, add, folder, list } = client()
  await add('imap', 'anna', imap.port)
  const accountId = mail.state().accounts[0]!.id
  mail.setPreferences(accountId, { outgoing: { host: '127.0.0.1', port: smtp.port, security: 'none' } })
  const message: OutgoingMessage = {
    accountId, to: 'Борис <boris@example.com>, mar', cc: '', bcc: 'secret@example.com', replyTo: 'office@example.com', subject: 'Среща',
    html: '<p>Hi <img src="data:image/png;base64,iVBORw0KGgo="></p>', text: 'Hi', attachments: [{ filename: 'отчет.txt', content: new TextEncoder().encode('report') }],
    inReplyTo: '<1@example.com>', references: ['<0@example.com>', '<1@example.com>']
  }
  const stored = () => imap.folder('Drafts').messages
  const first = await mail.saveDraft({ id: 'a', replaces: null, message })
  assert.deepEqual([first.local, first.problem, stored().length, mail.drafts()], [false, null, 1, []])
  assert.ok(stored()[0].flags.includes('\\Draft'))
  assert.equal(list(folder('Drafts').id)[0]!.id, first.replaces)

  // It comes back the way it was, with the address that isn't complete yet.
  const opened = await mail.loadDraft('b', first.replaces)
  const { html, text: _, attachments, ...rest } = opened.message
  const { html: _html, text: _text, attachments: _files, ...expected } = message
  assert.deepEqual(rest, expected)
  assert.match(html, /<img src="data:image\/png;base64,iVBORw0KGgo="/)
  assert.deepEqual(attachments.map((a) => [a.filename, 'content' in a && Buffer.from(a.content).toString()]), [['отчет.txt', 'report']])

  const second = await mail.saveDraft({ ...opened, message: { ...opened.message, to: 'boris@example.com', subject: 'Среща 2' } })
  assert.deepEqual([stored().length, list(folder('Drafts').id).map((m) => m.subject)], [1, ['Среща 2']])
  const last = await mail.loadDraft('b', second.replaces)
  assert.deepEqual([last.message.to, last.message.bcc], ['boris@example.com', 'secret@example.com'])
  mail.keepDraft(last, true)
  assert.deepEqual(await mail.send(last.message, last), [])
  assert.deepEqual([stored().length, list(folder('Drafts').id).length, mail.drafts().length], [0, 0, 0])
  assert.doesNotMatch(smtp.deliveries[0]!.raw, /secret@|unfinished/i)
})

test('a draft stays on this computer when the server is unreachable or has no Drafts folder', async () => {
  const { mail, letter } = await setup()
  const draft: Draft = { id: 'a', replaces: null, message: letter({ to: 'mar, ', attachments: [{ filename: 'a.txt', content: new TextEncoder().encode('one') }] }) }
  assert.deepEqual(await mail.saveDraft(draft), { replaces: null, local: true, problem: null })
  assert.deepEqual(mail.drafts().map((d) => [d.id, d.to, d.subject]), [['a', 'mar', 'Hello']])
  // Typing on stores the text without the attachments, which must stay.
  mail.keepDraft({ ...draft, message: { ...draft.message, subject: 'Changed', attachments: [] } }, false)
  const { message } = await mail.loadDraft('a', null)
  assert.deepEqual([message.subject, message.to, message.attachments.map((a) => a.filename)], ['Changed', 'mar, ', ['a.txt']])
  mail.discardDraft('a')
  assert.deepEqual(mail.drafts(), [])
  await assert.rejects(mail.loadDraft('a', null), /deleted/)

  const imap = await startServer('vera', [raw(1)], [], [], [], [])
  const other = client()
  await other.add('imap', 'vera', imap.port)
  await imap.stop()
  const offline = await other.mail.saveDraft({ ...draft, message: { ...draft.message, accountId: other.mail.state().accounts[0]!.id } })
  assert.equal(offline.local, true)
  assert.ok(offline.problem)
  assert.equal(other.mail.drafts().length, 1)
})
