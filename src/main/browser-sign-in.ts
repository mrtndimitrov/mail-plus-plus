import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { type Provider, PROVIDER_NAMES } from '../shared/providers.ts'
import type { Security } from '../shared/types.ts'

export interface SignInConfig {
  provider: Provider
  clientId: string
  /** Google issues one for desktop apps too, but does not treat it as confidential. Microsoft has none. */
  clientSecret?: string
  authorizeUrl: string
  tokenUrl: string
  /** The name of this computer in the address the browser returns to. */
  returnHost: string
  scope: string
  /** Must be among the granted permissions. */
  mailScope: string
  /** Extra parameters of the sign-in page. */
  options: Record<string, string>
  imap: { host: string; port: number; security: Security }
}

export const GOOGLE = {
  provider: 'google',
  authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
  tokenUrl: 'https://oauth2.googleapis.com/token',
  returnHost: '127.0.0.1',
  scope: 'openid email profile https://mail.google.com/',
  mailScope: 'https://mail.google.com/',
  options: { prompt: 'consent', access_type: 'offline' },
  imap: { host: 'imap.gmail.com', port: 993, security: 'tls' }
} as const

export const MICROSOFT = {
  provider: 'microsoft',
  // "common" takes personal, work and school accounts.
  authorizeUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
  tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
  // Microsoft accepts any port with this name, but not with 127.0.0.1.
  returnHost: 'localhost',
  scope: 'openid email profile offline_access https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send',
  mailScope: 'https://outlook.office.com/IMAP.AccessAsUser.All',
  options: { prompt: 'select_account' },
  imap: { host: 'outlook.office365.com', port: 993, security: 'tls' }
} as const

const SIGN_IN_TIMEOUT = 5 * 60_000

export interface Session {
  email: string
  /** What the mail server knows the account by. */
  username: string
  name: string
  refreshToken: string
}

interface TokenResponse {
  access_token: string
  expires_in: number
  refresh_token?: string
  id_token?: string
  scope?: string
}

const random = () => randomBytes(32).toString('base64url')

const page = (text: string) =>
  `<!doctype html><meta charset="utf-8"><meta name="color-scheme" content="light dark"><title>Mail++</title>
   <p style="font:18px system-ui;text-align:center;margin-top:30vh">${text}</p>`

/** Browser sign-in for desktop apps: system browser, PKCE and a one-time address on this computer. */
export class BrowserSignIn {
  readonly imap: SignInConfig['imap']
  private config: SignInConfig
  private name: string
  private openBrowser: (url: string) => unknown
  private cancelCurrent: (() => void) | null = null

  constructor(config: SignInConfig, openBrowser: (url: string) => unknown) {
    this.config = config
    this.imap = config.imap
    this.name = PROVIDER_NAMES[config.provider]
    this.openBrowser = openBrowser
  }

  cancel(): void {
    this.cancelCurrent?.()
  }

  async signIn(emailHint: string): Promise<Session> {
    this.cancel()
    const verifier = random()
    const { code, redirectUri } = await this.authorize(emailHint, createHash('sha256').update(verifier).digest('base64url'))
    const tokens = await this.token({
      grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri
    })
    // Google lets people untick individual permissions.
    if (!tokens.scope?.toLowerCase().split(' ').includes(this.config.mailScope.toLowerCase())) {
      throw new Error(`${this.name} sign-in worked, but without permission to read mail. Try again and allow access to your mail.`)
    }
    if (!tokens.refresh_token || !tokens.id_token) throw new Error(`${this.name} sent an incomplete answer. Try again.`)
    // Received directly from the provider over TLS, so its signature needs no separate check.
    const claims = JSON.parse(Buffer.from(tokens.id_token.split('.')[1] ?? '', 'base64url').toString())
    // Work accounts can sign in with another name than their address, and may have no address here at all.
    const names = [claims.email, claims.preferred_username].filter((n) => typeof n === 'string' && n.includes('@'))
    if (names.length === 0) throw new Error(`${this.name} did not say which email address this account has.`)
    return { email: names[0], username: names.at(-1), name: claims.name ?? '', refreshToken: tokens.refresh_token }
  }

  /**
   * Returns a function that supplies a valid access token, renewing it when it is about to expire.
   * Microsoft also sends a new refresh token then: `replaced` gets it, with the one before it.
   */
  accessTokens(refreshToken: string, replaced: (next: string, before: string) => void): (renew?: boolean) => Promise<string> {
    let current: { token: string; expires: number } | null = null
    return async (renew = false) => {
      if (!current || renew || Date.now() > current.expires) {
        const tokens = await this.token({ grant_type: 'refresh_token', refresh_token: refreshToken })
        current = { token: tokens.access_token, expires: Date.now() + (tokens.expires_in - 60) * 1000 }
        if (tokens.refresh_token && tokens.refresh_token !== refreshToken) {
          const before = refreshToken
          refreshToken = tokens.refresh_token
          replaced(refreshToken, before)
        }
      }
      return current.token
    }
  }

  private authorize(emailHint: string, challenge: string): Promise<{ code: string; redirectUri: string }> {
    return new Promise((resolve, reject) => {
      const state = random()
      let redirectUri = ''
      const server = createServer((request, response) => {
        const url = new URL(request.url ?? '/', 'http://127.0.0.1')
        // Browsers also ask for a favicon, and other programs could call this address.
        if (url.pathname !== '/' || url.searchParams.get('state') !== state) {
          response.writeHead(404).end()
          return
        }
        const code = url.searchParams.get('code')
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' })
        response.end(page(code ? 'You can close this tab and go back to Mail++.' : 'Sign-in was not completed. You can close this tab.'))
        const problem = url.searchParams.get('error')
        finish(() => code
          ? resolve({ code, redirectUri })
          : reject(new Error(problem === 'access_denied' ? `${this.name} sign-in was declined.` : `${this.name} sign-in failed (${url.searchParams.get('error_description') ?? problem}).`)))
      })
      const finish = (settle: () => void) => {
        clearTimeout(timer)
        if (this.cancelCurrent === cancel) this.cancelCurrent = null
        server.close()
        settle()
      }
      const cancel = () => finish(() => reject(new Error(`${this.name} sign-in was cancelled.`)))
      const timer = setTimeout(() => finish(() => reject(new Error(`${this.name} sign-in took too long. Try again.`))), SIGN_IN_TIMEOUT)
      this.cancelCurrent = cancel

      server.on('error', (error) => finish(() => reject(error)))
      server.listen(0, '127.0.0.1', () => {
        redirectUri = `http://${this.config.returnHost}:${(server.address() as AddressInfo).port}`
        const url = new URL(this.config.authorizeUrl)
        url.search = new URLSearchParams({
          client_id: this.config.clientId,
          redirect_uri: redirectUri,
          response_type: 'code',
          scope: this.config.scope,
          code_challenge: challenge,
          code_challenge_method: 'S256',
          state,
          login_hint: emailHint,
          ...this.config.options
        }).toString()
        this.openBrowser(url.href)
      })
    })
  }

  private async token(params: Record<string, string>): Promise<TokenResponse> {
    let response: Response
    try {
      response = await fetch(this.config.tokenUrl, {
        method: 'POST',
        body: new URLSearchParams({
          ...params, client_id: this.config.clientId, ...(this.config.clientSecret && { client_secret: this.config.clientSecret })
        }),
        signal: AbortSignal.timeout(15_000)
      })
    } catch {
      throw new Error(`Can't reach ${this.name}. Check your internet connection.`)
    }
    const body = await response.json().catch(() => ({}))
    if (response.ok) return body
    if (body.error === 'invalid_grant') {
      throw new Error(`${this.name} sign-in has expired or was withdrawn. Open the account settings and sign in again.`)
    }
    throw new Error(`${this.name} refused the sign-in: ${body.error_description ?? body.error ?? response.status}`)
  }
}
