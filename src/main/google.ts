import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Security } from '../shared/types.ts'

export interface GoogleConfig {
  clientId: string
  /** Google issues one for desktop apps too, but does not treat it as confidential. */
  clientSecret: string
  authorizeUrl: string
  tokenUrl: string
  imap: { host: string; port: number; security: Security }
}

export const GOOGLE = {
  authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
  tokenUrl: 'https://oauth2.googleapis.com/token',
  imap: { protocol: 'imap', host: 'imap.gmail.com', port: 993, security: 'tls' }
} as const

const MAIL_SCOPE = 'https://mail.google.com/'
const SIGN_IN_TIMEOUT = 5 * 60_000

export interface GoogleSession {
  email: string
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

/** Google sign-in for desktop apps: system browser, PKCE and a one-time address on this computer. */
export class Google {
  readonly imap: GoogleConfig['imap']
  private config: GoogleConfig
  private openBrowser: (url: string) => unknown
  private cancelCurrent: (() => void) | null = null

  constructor(config: GoogleConfig, openBrowser: (url: string) => unknown) {
    this.config = config
    this.imap = config.imap
    this.openBrowser = openBrowser
  }

  cancel(): void {
    this.cancelCurrent?.()
  }

  async signIn(emailHint: string): Promise<GoogleSession> {
    this.cancel()
    const verifier = random()
    const { code, redirectUri } = await this.authorize(emailHint, createHash('sha256').update(verifier).digest('base64url'))
    const tokens = await this.token({
      grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri
    })
    // Google lets people untick individual permissions.
    if (!tokens.scope?.split(' ').includes(MAIL_SCOPE)) {
      throw new Error('Google sign-in worked, but without permission to read mail. Try again and allow access to Gmail.')
    }
    if (!tokens.refresh_token || !tokens.id_token) throw new Error('Google sent an incomplete answer. Try again.')
    // Received directly from Google over TLS, so its signature needs no separate check.
    const claims = JSON.parse(Buffer.from(tokens.id_token.split('.')[1] ?? '', 'base64url').toString())
    return { email: claims.email, name: claims.name ?? '', refreshToken: tokens.refresh_token }
  }

  /** Returns a function that supplies a valid access token, renewing it when it is about to expire. */
  accessTokens(refreshToken: string): (renew?: boolean) => Promise<string> {
    let current: { token: string; expires: number } | null = null
    return async (renew = false) => {
      if (!current || renew || Date.now() > current.expires) {
        const tokens = await this.token({ grant_type: 'refresh_token', refresh_token: refreshToken })
        current = { token: tokens.access_token, expires: Date.now() + (tokens.expires_in - 60) * 1000 }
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
          : reject(new Error(problem === 'access_denied' ? 'Google sign-in was declined.' : `Google sign-in failed (${problem}).`)))
      })
      const finish = (settle: () => void) => {
        clearTimeout(timer)
        if (this.cancelCurrent === cancel) this.cancelCurrent = null
        server.close()
        settle()
      }
      const cancel = () => finish(() => reject(new Error('Google sign-in was cancelled.')))
      const timer = setTimeout(() => finish(() => reject(new Error('Google sign-in took too long. Try again.'))), SIGN_IN_TIMEOUT)
      this.cancelCurrent = cancel

      server.on('error', (error) => finish(() => reject(error)))
      server.listen(0, '127.0.0.1', () => {
        redirectUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
        const url = new URL(this.config.authorizeUrl)
        url.search = new URLSearchParams({
          client_id: this.config.clientId,
          redirect_uri: redirectUri,
          response_type: 'code',
          scope: `openid email profile ${MAIL_SCOPE}`,
          code_challenge: challenge,
          code_challenge_method: 'S256',
          state,
          login_hint: emailHint,
          prompt: 'consent',
          access_type: 'offline'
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
        body: new URLSearchParams({ ...params, client_id: this.config.clientId, client_secret: this.config.clientSecret }),
        signal: AbortSignal.timeout(15_000)
      })
    } catch {
      throw new Error("Can't reach Google. Check your internet connection.")
    }
    const body = await response.json().catch(() => ({}))
    if (response.ok) return body
    if (body.error === 'invalid_grant') {
      throw new Error('Google sign-in has expired or was withdrawn. Open the account settings and sign in again.')
    }
    throw new Error(`Google refused the sign-in: ${body.error_description ?? body.error ?? response.status}`)
  }
}
