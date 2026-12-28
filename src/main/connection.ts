import { simpleParser, type ParsedMail } from 'mailparser'
import { addressLine } from '../shared/compose.ts'
import type { OutgoingMessage } from '../shared/types.ts'
import type { Flag, FolderInput, MessageBody, MessageLocation, Store } from './store.ts'

/** Supplies the sign-in data for each new connection. `retry` is true after the last one was rejected. */
export type Credentials = (retry: boolean) => Promise<{ pass: string } | { accessToken: string }>

/** How many messages each "older messages" step downloads. */
export const PAGE = 100

/** One account's link to its mail server, whichever protocol it speaks. Connects on demand. */
export interface MailConnection {
  /** Resolves once the server has accepted the sign-in. */
  signIn(): Promise<void>
  listFolders(): Promise<FolderInput[]>
  /** The name the owner goes by, read from mail: mail servers have no such field. */
  findOwnerName(email: string): Promise<string | undefined>
  /**
   * Brings the cached part of a folder up to date, and fills it up to FIRST_MESSAGES.
   * Resolves to true when it stopped before that was done, to let other work in between.
   */
  syncFolder(store: Store, folderId: number, path: string): Promise<boolean>
  /** Downloads the page of headers before the oldest cached message. False when there are no more. */
  loadOlder(store: Store, folderId: number, path: string): Promise<boolean>
  /** The complete message as it was sent. */
  fetchSource(at: MessageLocation): Promise<Buffer>
  /** The messages must share a folder. */
  setFlag(messages: MessageLocation[], flag: Flag, on: boolean): Promise<void>
  /**
   * Puts a tag's keyword on messages that share a folder, or takes it off.
   * Resolves to false when the server doesn't accept it, so it has to be remembered here.
   */
  setKeyword(messages: MessageLocation[], keyword: string, on: boolean): Promise<boolean>
  /** Moves messages that share a folder to the folder `path`. */
  move(messages: MessageLocation[], path: string): Promise<void>
  /** Deletes messages that share a folder for good. */
  delete(messages: MessageLocation[]): Promise<void>
  markAllSeen(path: string): Promise<void>
  /** Puts a message in a folder. */
  append(path: string, message: Buffer, flags: string[]): Promise<void>
  close(): void
}

/** The message ids, such as "<a@b>", in the values of reply headers. */
export const messageIds = (...values: (string | undefined)[]): string[] =>
  values.flatMap((value) => value?.match(/<[^<>\s]+>/g) ?? [])

/** Attachments a person would want to see: inline images already shown in the HTML are left out. */
const listed = (mail: ParsedMail) =>
  mail.attachments.filter((a) => !(a.related && a.contentType.startsWith('image/')))

export async function parseBody(source: Buffer): Promise<MessageBody> {
  const mail = await simpleParser(source)
  return {
    html: mail.html || null,
    text: mail.text ?? '',
    attachments: listed(mail).map((a, index) => ({ index, filename: a.filename || 'attachment', size: a.size })),
    reply: {
      replyTo: (mail.replyTo?.value ?? []).filter((a) => a.address).map((a) => ({ name: a.name, address: a.address! })),
      references: messageIds(...[mail.references ?? mail.inReplyTo ?? []].flat())
    }
  }
}

export async function parseAttachment(source: Buffer, index: number): Promise<Buffer> {
  const attachment = listed(await simpleParser(source))[index]
  if (!attachment) throw new Error('This attachment is no longer on the server.')
  return attachment.content
}

/** Holds the recipients of a draft as typed, while they are not complete addresses yet. */
const TYPED = 'X-Unfinished-Recipients'
type Typed = Pick<OutgoingMessage, 'to' | 'cc' | 'bcc' | 'replyTo'>

// The spaces are where the line can be folded.
export const typedHeader = ({ to, cc, bcc, replyTo }: Typed): Record<string, string> =>
  ({ [TYPED]: Buffer.from(JSON.stringify({ to, cc, bcc, replyTo })).toString('base64').replace(/.{60}(?=.)/g, '$& ') })

/** Turns a message from a Drafts folder back into what was being written. */
export async function parseDraft(source: Buffer, accountId: number): Promise<OutgoingMessage> {
  const mail = await simpleParser(source)
  const line = (...found: (ParsedMail['to'] | ParsedMail['replyTo'])[]) =>
    addressLine(found.flat().flatMap((a) => a?.value ?? []).flatMap((a) => a.group ?? [a]).map((a) => ({ name: a.name, address: a.address ?? '' })))
  let typed: Typed = { to: line(mail.to), cc: line(mail.cc), bcc: line(mail.bcc), replyTo: line(mail.replyTo) }
  const header = mail.headers.get(TYPED.toLowerCase())
  if (typeof header === 'string') {
    try {
      const { to, cc, bcc, replyTo } = JSON.parse(Buffer.from(header.replace(/\s/g, ''), 'base64').toString())
      typed = { to: String(to), cc: String(cc), bcc: String(bcc), replyTo: String(replyTo) }
    } catch { /* The complete addresses are still there. */ }
  }
  return {
    accountId, ...typed, subject: mail.subject ?? '', html: mail.html || '', text: mail.text ?? '',
    attachments: listed(mail).map((a) => ({ filename: a.filename || 'attachment', content: a.content })),
    inReplyTo: messageIds(mail.inReplyTo)[0] ?? null,
    references: messageIds(...[mail.references ?? []].flat())
  }
}
