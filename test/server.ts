import type { AddressInfo } from 'node:net'
// @ts-expect-error no type definitions
import hoodiecrow from 'hoodiecrow-imap'

export const PASSWORD = 'secret'

export function raw(n: number, subject = `Message ${n}`): string {
  const date = new Date(Date.UTC(2026, 0, 1, 0, n)).toUTCString().replace('GMT', '+0000')
  return `From: Sender ${n} <sender${n}@example.com>\r\nTo: me@example.com\r\nSubject: ${subject}\r\nDate: ${date}\r\nMessage-ID: <${n}@example.com>\r\n\r\nBody ${n}`
}

/** An in-memory IMAP server holding `messages` in its inbox, plus a few folders. */
export async function startServer(user: string, messages: (string | object)[], sent: string[] = [], plugins: string[] = [], junk: string[] = [], drafts?: string[]) {
  const server = hoodiecrow({
    plugins: ['IDLE', 'SPECIAL-USE', 'SASL-IR', 'XOAUTH2', ...plugins],
    users: { [user]: { password: PASSWORD, xoauth2: { accessToken: 'token-1' } } },
    storage: {
      INBOX: { messages: messages.map((m) => (typeof m === 'string' ? { raw: m } : m)) },
      '': {
        separator: '/',
        folders: {
          Trash: { 'special-use': '\\Trash' },
          Projects: { folders: { // Книги, in the encoding IMAP uses for folder names.
          '&BBoEPQQ4BDMEOA-': { messages: [{ raw: raw(1, 'In a folder') }] } } },
          'Projects old': {},
          Sent: { 'special-use': '\\Sent', messages: sent.map((m) => ({ raw: m })) },
          ...(drafts && { Drafts: { 'special-use': '\\Drafts', messages: drafts.map((m) => ({ raw: m })) } }),
          ...(junk.length > 0 && { Junk: { 'special-use': '\\Junk', messages: junk.map((m) => ({ raw: m })) } })
        }
      }
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    port: (server.address() as AddressInfo).port,
    append: (text: string, flags: string[] = []) => server.appendMessage(server.getMailbox('INBOX'), flags, false, text),
    /** Makes the server accept only this access token from now on. */
    setToken: (token: string) => { server.users[user].xoauth2.accessToken = token },
    inbox: () => server.getMailbox('INBOX'),
    folder: (path: string) => server.getMailbox(path),
    stop: () => new Promise<void>((resolve) => { server.close(() => resolve()) })
  }
}
