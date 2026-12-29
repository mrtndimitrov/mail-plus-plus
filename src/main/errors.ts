import type { Account, Protocol } from '../shared/types.ts'

const MICROSOFT_REFUSED = 'Microsoft did not allow access to this mailbox. For Outlook.com, Hotmail, Live and MSN addresses, open Outlook.com in your browser and allow IMAP under Settings > Mail > Forwarding and IMAP, then try again. For a work or school account, ask your administrator whether IMAP and this app are allowed.'

const CERTIFICATE_CODES = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID'
])

/** Turns a connection or mail server error into a sentence that says what to do next. */
export function describeError(error: unknown, account?: { host: string; auth?: Account['auth']; protocol?: Protocol }): string {
  const host = account?.host
  const e = error as {
    code?: string; message?: string; authenticationFailed?: boolean; tlsFailed?: boolean; responseText?: string
  }
  const server = host ?? 'the mail server'

  // Said when the sign-in was right but the mailbox is closed to mail apps.
  if (account?.auth === 'microsoft' && (e.authenticationFailed || /authenticated but not connected/i.test(e.responseText ?? ''))) return MICROSOFT_REFUSED
  if (e.authenticationFailed) {
    if (account?.auth === 'google') {
      return 'Google did not allow access to this mailbox. For a work or school account, ask your administrator whether IMAP and this app are allowed.'
    }
    if (host && /gmail|google/i.test(host)) {
      return 'Google rejected the sign-in. Gmail needs an app password, which you create in your Google Account under Security.'
    }
    if (host && /outlook|office365|hotmail/i.test(host)) {
      return 'Microsoft rejected the sign-in. Outlook and Microsoft 365 only accept browser sign-in. Remove this account and add it again to sign in with Microsoft.'
    }
    if (account?.protocol === 'pop3') {
      return `${server} rejected the username or password. Some providers need POP3 access turned on in their webmail settings first, or an app password instead of your normal one.`
    }
    return `${server} rejected the username or password. Some providers need an app password instead of your normal one.`
  }
  if (e.code && CERTIFICATE_CODES.has(e.code)) {
    return `The security certificate of ${server} is not trusted (${e.code}). Check the server name.`
  }
  switch (e.code) {
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return `Can't find ${server}. Check the server name and your internet connection.`
    case 'POP3_IN_USE':
      return `Another program is reading this mailbox on ${server}. It will be checked again shortly.`
    case 'POP3_BUSY':
      return `${server} is not accepting sign-ins right now. Try again in a few minutes.`
    case 'ECONNREFUSED':
      return `${server} refused the connection. Check the port.`
    case 'ETIMEDOUT':
    case 'ETIMEOUT':
    case 'CONNECT_TIMEOUT':
    case 'GREETING_TIMEOUT':
    case 'EHOSTUNREACH':
    case 'ENETUNREACH':
      return `${server} did not respond. Check the port, the security setting and your internet connection.`
  }
  if (e.tlsFailed || e.code?.startsWith('ERR_SSL')) {
    return `Can't make a secure connection to ${server}. Check that the port matches the security setting.`
  }
  if (e.code === 'NoConnection' || e.code === 'EConnectionClosed' || e.code === 'ECONNRESET') {
    return `The connection to ${server} was lost. Try again.`
  }
  return e.responseText || e.message || 'Something went wrong. Try again.'
}

/** The same for a message that could not be sent, whose errors look different. */
export function describeSendError(error: unknown, host: string, auth: Account['auth']): string {
  const e = error as { code?: string; message?: string; response?: string }
  if (e.code === 'EAUTH' && /SmtpClientAuth|5\.7\.139/i.test(e.response ?? '')) {
    return 'Microsoft has turned off sending from mail apps for this mailbox. For a work or school account, your administrator can allow it (SMTP AUTH). For a personal one, contact Outlook.com support.'
  }
  if (e.code === 'EAUTH' && auth === 'microsoft') return 'Microsoft did not accept the sign-in for sending. Open the account settings and sign in again.'
  if (e.code === 'EAUTH') return describeError({ authenticationFailed: true }, { host, auth })
  if (e.response && (e.code === 'EENVELOPE' || e.code === 'EMESSAGE')) return `${host} did not accept the message: ${e.response}`
  if (e.code === 'ETLS') return describeError({ tlsFailed: true }, { host })
  // The library replaces the original code, but keeps it in the text.
  const code = /\b(E[A-Z_]{4,}|ERR_[A-Z_]+|[A-Z_]*CERT[A-Z_]*)\b/.exec(e.message ?? '')?.[1]
  return describeError({ code: code ?? { ECONNECTION: 'ECONNRESET', EDNS: 'ENOTFOUND' }[e.code ?? ''] ?? e.code, message: e.message }, { host })
}
