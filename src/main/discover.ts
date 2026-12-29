import { resolveMx, resolveSrv } from 'node:dns/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { connect as connectPlain } from 'node:net'
import { connect } from 'node:tls'
import type { OutgoingServer, Protocol, ServerSettings } from '../shared/types.ts'

const TIMEOUT = 5000
/** How much longer IMAP lookups may take once a POP3 server is known. */
const IMAP_GRACE = 1500

const SERVICES = {
  imap: { port: 993, srv: '_imaps._tcp', greeting: '* OK' },
  pop3: { port: 995, srv: '_pop3s._tcp', greeting: '+OK' }
}

/** The first encrypted server among the `tag` elements of a Thunderbird-style autoconfig document. */
function readServer(xml: string, email: string, tag: string, type: string): Omit<ServerSettings, 'protocol'> | undefined {
  const [local, domain] = email.split('@')
  const servers = new RegExp(`<${tag}\\s+type="${type}"\\s*>([\\s\\S]*?)</${tag}>`, 'gi')
  for (const [, body] of xml.matchAll(servers)) {
    const value = (tag: string) =>
      (new RegExp(`<${tag}>\\s*([^<]*?)\\s*</${tag}>`, 'i').exec(body!)?.[1] ?? '')
        .replaceAll('%EMAILADDRESS%', email)
        .replaceAll('%EMAILLOCALPART%', local!)
        .replaceAll('%EMAILDOMAIN%', domain!)
    const security = { SSL: 'tls', STARTTLS: 'starttls' }[value('socketType').toUpperCase()]
    const port = Number(value('port'))
    if (value('hostname') && port && security) {
      return { host: value('hostname'), port, security: security as ServerSettings['security'], username: value('username') || email }
    }
  }
  return undefined
}

export function parseAutoconfig(xml: string, email: string, protocol: Protocol): ServerSettings | undefined {
  const server = readServer(xml, email, 'incomingServer', protocol)
  return server && { protocol, ...server }
}

export function parseOutgoing(xml: string, email: string): OutgoingServer | undefined {
  const server = readServer(xml, email, 'outgoingServer', 'smtp')
  return server && { host: server.host, port: server.port, security: server.security }
}

async function fetchDocument(url: string): Promise<string> {
  const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT) })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return response.text()
}

const providerDatabase = (domain: string) => fetchDocument(`https://autoconfig.thunderbird.net/v1.1/${domain}`)

async function readDocument(document: Promise<string>, email: string, protocol: Protocol): Promise<ServerSettings> {
  const settings = parseAutoconfig(await document, email, protocol)
  if (!settings) throw new Error(`No ${protocol} server listed`)
  return settings
}

/** Where the domain's mail is delivered. For a company domain this reveals who hosts it. */
async function mailExchange(domain: string): Promise<string> {
  const records = (await resolveMx(domain)).sort((a, b) => a.priority - b.priority)
  const exchange = records[0]?.exchange.toLowerCase()
  if (!exchange) throw new Error('No MX record')
  return exchange
}

function knownHost(exchange: string, email: string): ServerSettings {
  const settings = { protocol: 'imap', port: 993, security: 'tls', username: email } as const
  if (/(^|\.)(google|googlemail)\.com$/.test(exchange)) return { ...settings, host: 'imap.gmail.com' }
  if (/\.(outlook\.com|mx\.microsoft)$/.test(exchange)) return { ...settings, host: 'outlook.office365.com' }
  throw new Error('Not a known host')
}

function hostDocument(exchange: string, domain: string): Promise<string> {
  const provider = exchange.split('.').slice(-2).join('.')
  if (provider === domain) throw new Error('Not hosted elsewhere')
  return providerDatabase(provider)
}

/** The standard DNS record for announcing a mail server (RFC 6186). */
async function fromSrv(domain: string, email: string, protocol: Protocol): Promise<ServerSettings> {
  const [record] = (await resolveSrv(`${SERVICES[protocol].srv}.${domain}`)).sort((a, b) => a.priority - b.priority)
  // "." means the domain states that it has no such service.
  if (!record || !record.name || record.name === '.') throw new Error('No SRV record')
  return { protocol, host: record.name, port: record.port, security: 'tls', username: email }
}

/** Resolves when a mail server with a valid certificate answers on the standard port. */
function probe(host: string, email: string, protocol: Protocol): Promise<ServerSettings> {
  const { port, greeting } = SERVICES[protocol]
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port, servername: host })
    // An overall limit: a socket timeout would restart with every byte received.
    const timer = setTimeout(() => socket.destroy(new Error('Timed out')), TIMEOUT)
    socket.once('data', (data) => {
      if (data.toString('latin1').startsWith(greeting)) resolve({ protocol, host, port, security: 'tls', username: email })
      socket.destroy()
    })
    socket.on('error', reject)
    socket.on('close', () => {
      clearTimeout(timer)
      reject(new Error('No greeting'))
    })
  })
}

/** The first success in order of preference, without waiting for less preferred lookups. */
export async function firstSuccess<T>(attempts: Promise<T>[]): Promise<T | undefined> {
  const settled = attempts.map((a) => a.then((value) => ({ value }), () => null))
  for (const attempt of settled) {
    const result = await attempt
    if (result) return result.value
  }
  return undefined
}

/** Any IMAP result beats any POP3 one, but a found POP3 server only waits `grace` ms for IMAP to answer. */
export async function preferImap<T>(imap: Promise<T>[], pop3: Promise<T>[], grace = IMAP_GRACE): Promise<T | undefined> {
  const bestImap = firstSuccess(imap)
  const bestPop3 = firstSuccess(pop3)
  const fallback = async () => {
    const found = await bestPop3
    if (!found) return bestImap
    const anyImap = await Promise.race([Promise.any(imap).catch(() => undefined), delay(grace, undefined)])
    return anyImap ? bestImap : found
  }
  return Promise.race([bestImap.then((found) => found ?? bestPop3), fallback()])
}

/**
 * Finds the mail server for an address. All lookups run at once; what the domain itself publishes
 * wins, then Mozilla's provider database, then DNS, then the usual server names. POP3 is only chosen
 * where there is no IMAP. Only domain names are sent, never the full address.
 */
export async function discover(input: string): Promise<ServerSettings & { found: boolean }> {
  const email = input.trim()
  const domain = email.split('@')[1]?.toLowerCase()
  if (!domain || !/^[^\s/?#:@]+\.[^\s/?#:@]+$/.test(domain)) throw new Error('Enter a full email address.')
  const documents = [
    fetchDocument(`https://autoconfig.${domain}/mail/config-v1.1.xml`),
    fetchDocument(`https://${domain}/.well-known/autoconfig/mail/config-v1.1.xml`),
    providerDatabase(domain)
  ]
  const exchange = mailExchange(domain)
  const hosted = exchange.then((e) => hostDocument(e, domain))
  const lookups = (protocol: Protocol, names: string[]) => [
    ...documents.map((d) => readDocument(d, email, protocol)),
    fromSrv(domain, email, protocol),
    ...(protocol === 'imap' ? [exchange.then((e) => knownHost(e, email))] : []),
    readDocument(hosted, email, protocol),
    ...names.map((name) => probe(name, email, protocol))
  ]
  const settings = await preferImap(
    lookups('imap', [`imap.${domain}`, `mail.${domain}`, domain]),
    lookups('pop3', [`pop3.${domain}`, `pop.${domain}`, `mail.${domain}`, domain])
  )
  return settings
    ? { ...settings, found: true }
    : { protocol: 'imap', host: `imap.${domain}`, port: 993, security: 'tls', username: email, found: false }
}

async function outgoingSrv(domain: string, service: string, security: OutgoingServer['security']): Promise<OutgoingServer> {
  const [record] = (await resolveSrv(`${service}._tcp.${domain}`)).sort((a, b) => a.priority - b.priority)
  if (!record || !record.name || record.name === '.') throw new Error('No SRV record')
  return { host: record.name, port: record.port, security }
}

/** Resolves when an outgoing server answers. On port 587 encryption starts later, and is required then. */
function probeOutgoing(host: string, port: 465 | 587): Promise<OutgoingServer> {
  return new Promise((resolve, reject) => {
    const socket = port === 465 ? connect({ host, port, servername: host }) : connectPlain({ host, port })
    const timer = setTimeout(() => socket.destroy(new Error('Timed out')), TIMEOUT)
    socket.once('data', (data) => {
      if (data.toString('latin1').startsWith('220')) resolve({ host, port, security: port === 465 ? 'tls' : 'starttls' })
      socket.destroy()
    })
    socket.on('error', reject)
    socket.on('close', () => {
      clearTimeout(timer)
      reject(new Error('No greeting'))
    })
  })
}

/** Finds the server that sends mail for an address, in the same order as `discover`. */
export async function discoverOutgoing(email: string, incomingHost: string): Promise<OutgoingServer | undefined> {
  const domain = email.split('@')[1]!.toLowerCase()
  const known: Record<string, OutgoingServer> = {
    'imap.gmail.com': { host: 'smtp.gmail.com', port: 465, security: 'tls' },
    'outlook.office365.com': {
      // Personal accounts have a server of their own.
      host: /^(outlook|hotmail|live|msn|passport|windowslive)\./.test(domain) ? 'smtp-mail.outlook.com' : 'smtp.office365.com',
      port: 587, security: 'starttls'
    }
  }
  if (known[incomingHost.toLowerCase()]) return known[incomingHost.toLowerCase()]
  const read = async (document: Promise<string>) => {
    const found = parseOutgoing(await document, email)
    if (!found) throw new Error('No outgoing server listed')
    return found
  }
  // The incoming server's name is a good hint where the domain's own names lead nowhere.
  const sibling = incomingHost.replace(/^(imap|pop3?|mail)\./i, 'smtp.')
  const names = [...new Set([`smtp.${domain}`, sibling, incomingHost, `mail.${domain}`])]
  return firstSuccess([
    read(fetchDocument(`https://autoconfig.${domain}/mail/config-v1.1.xml`)),
    read(fetchDocument(`https://${domain}/.well-known/autoconfig/mail/config-v1.1.xml`)),
    read(providerDatabase(domain)),
    outgoingSrv(domain, '_submissions', 'tls'),
    outgoingSrv(domain, '_submission', 'starttls'),
    read(mailExchange(domain).then((e) => hostDocument(e, domain))),
    ...names.map((name) => probeOutgoing(name, 465)),
    ...names.map((name) => probeOutgoing(name, 587))
  ])
}
