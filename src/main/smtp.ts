import { randomUUID } from 'node:crypto'
import { createTransport } from 'nodemailer'
import parseAddresses from 'nodemailer/lib/addressparser'
import MailComposer from 'nodemailer/lib/mail-composer'
import type { Address, OutgoingServer } from '../shared/types.ts'
import type { Credentials } from './connection.ts'

export interface Letter {
  from: Address
  to: Address[]
  cc: Address[]
  bcc: Address[]
  replyTo: Address[]
  subject: string
  html: string
  text: string
  attachments: { filename: string; content: Uint8Array }[]
  /** The id of the message this answers, and of those before it. */
  inReplyTo: string | null
  references: string[]
  messageId?: string
  headers?: Record<string, string>
}

export const isAddress = (text: string): boolean => /^[^\s@<>,"]+@[^\s@<>,"]+\.[^\s@<>,".]+$/.test(text)

/** Reads a typed line of recipients, separated by commas or semicolons. */
export function readRecipients(line: string): Address[] {
  // Within quotes these are part of a name.
  const separated = line.replace(/"(?:[^"\\]|\\.)*"|[;\n]/g, (match) => (match.length > 1 ? match : ','))
  return parseAddresses(separated, { flatten: true }).map(({ name, address }) => {
    if (!isAddress(address ?? '')) {
      throw new Error(`“${address || name}” is not a complete email address.`)
    }
    return { name: name ?? '', address: address! }
  })
}

/** `sent` is what goes out; `copy`, for the Sent folder, also lists the Bcc recipients. */
export async function buildLetter(letter: Letter): Promise<{ sent: Buffer; copy: Buffer }> {
  // Pasted pictures become attachments that the text refers to, as many programs don't show them otherwise.
  const pictures: { filename: string; cid: string; content: Buffer; contentType: string; contentDisposition: 'inline' }[] = []
  const html = letter.html.replace(/(<img\b[^>]*?\ssrc=")data:(image\/([a-z0-9]+)[^;,"]*);base64,([^"]+)"/gi, (_, start, contentType, type, data) => {
    const cid = `${randomUUID()}@picture`
    pictures.push({ filename: `picture-${pictures.length + 1}.${type}`, cid, content: Buffer.from(data, 'base64'), contentType, contentDisposition: 'inline' })
    return `${start}cid:${cid}"`
  })
  const node = new MailComposer({
    ...letter,
    inReplyTo: letter.inReplyTo ?? undefined,
    html,
    attachments: [...pictures, ...letter.attachments.map((a) => ({ filename: a.filename, content: Buffer.from(a.content) }))],
    disableFileAccess: true,
    disableUrlAccess: true
  }).compile()
  const sent = await node.build()
  node.keepBcc = true
  return { sent, copy: await node.build() }
}

/** Hands a message to the outgoing server. Resolves to the recipients it refused, if it took the others. */
export async function deliver(
  server: OutgoingServer, username: string, credentials: Credentials, envelope: { from: string; to: string[] }, raw: Buffer
): Promise<string[]> {
  const attempt = async (retry: boolean) => {
    const secret = await credentials(retry)
    const transport = createTransport({
      host: server.host, port: server.port,
      secure: server.security === 'tls',
      // Refuses to continue unencrypted, so a stripped STARTTLS can't expose the password.
      requireTLS: server.security === 'starttls',
      ignoreTLS: server.security === 'none',
      auth: 'pass' in secret
        ? { user: username, pass: secret.pass }
        : { type: 'OAuth2', user: username, accessToken: secret.accessToken },
      // The default would tell every recipient the name of this computer.
      name: '[127.0.0.1]',
      connectionTimeout: 15_000, greetingTimeout: 10_000, socketTimeout: 120_000
    })
    try {
      const { rejected } = await transport.sendMail({ envelope, raw })
      return rejected ?? []
    } finally {
      transport.close()
    }
  }
  try {
    return await attempt(false)
  } catch (error) {
    // An access token may have expired. A rejected password would only be rejected again.
    if ((error as { code?: string }).code !== 'EAUTH' || !('accessToken' in (await credentials(false)))) throw error
    return attempt(true)
  }
}
