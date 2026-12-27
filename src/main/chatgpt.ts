import { createHash, createPublicKey, randomBytes, randomUUID, verify } from 'node:crypto'
import { createServer, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { AiModel, ChatGptStatus } from '../shared/types.ts'

/**
 * Sign in with ChatGPT, so that summaries use the person's ChatGPT plan (OpenAI's "ChatGPT plan usage" for
 * locally run apps: https://developers.openai.com/siwc/token-sharing-open-source).
 *
 * The app registers itself once per ChatGPT account: the first sign-in uses a general client id, and the
 * callback brings the one issued for this app, which later sign-ins reuse. Each goes through the browser,
 * back to a listener on 127.0.0.1, with PKCE. The access token stays in memory.
 */
export interface OpenAiEndpoints {
  issuer: string
  api: string
}
export const OPENAI: OpenAiEndpoints = { issuer: 'https://auth.openai.com', api: 'https://api.openai.com/v1' }

const PLAN_SCOPE = 'chatgpt.tokens.use.direct'
const SCOPES = `openid profile email offline_access resource.invoke ${PLAN_SCOPE}`
const NEW_CLIENT = 'dynamic_agent_client'
/** How ChatGPT lists this app. The same on every computer. */
const APP_NAME = 'Mail++'
const SIGN_IN_TIMEOUT = 5 * 60_000
const REQUEST_TIMEOUT = 30_000
/** Clock difference allowed when checking the ID token's times, in seconds. */
const LEEWAY = 60
/** A refresh token that can't be used again. */
const ENDED = new Set(['invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired', 'refresh_token_invalidated', 'refresh_token_reused'])

/** What is kept, encrypted as a whole. */
interface Saved {
  /** Stands for this computer. Made once. */
  hostId: string
  clientId: string
  subject: string
  email: string
  name: string
  scopes: string[]
  idToken: string
  refreshToken: string
}
const NOBODY: Saved = { hostId: '', clientId: '', subject: '', email: '', name: '', scopes: [], idToken: '', refreshToken: '' }

export interface Safe {
  read(): string | null
  write(text: string): void
}

class SignInError extends Error {
  code: string
  constructor(message: string, code: string) {
    super(message)
    this.code = code
  }
}

const random = () => randomBytes(32).toString('base64url')
const sha256 = (text: string) => createHash('sha256').update(text).digest('base64url')
const escapeHtml = (text: string) => text.replace(/[<>&"']/g, (c) => `&#${c.charCodeAt(0)};`)
const text = (value: unknown) => (typeof value === 'string' ? value : '')

const callbackPage = (title: string, body: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<style>:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;max-width:34em;margin:18vh auto;padding:0 24px}h1{font-size:24px}</style></head>
<body><h1>${escapeHtml(title)}</h1><p>${escapeHtml(body)}</p></body></html>`

export class ChatGpt {
  private saved: Saved | null = null
  private access: { token: string; until: number } | null = null
  private refreshing: Promise<string> | null = null
  private pending: { url: string; done: Promise<void>; cancel(): void } | null = null
  private keys: { list: (JsonWebKey & { kid?: string })[]; at: number } | null = null
  private known: { models: AiModel[]; at: number } | null = null
  private safe: Safe
  private openBrowser: (url: string) => void
  private endpoints: OpenAiEndpoints

  constructor(safe: Safe, openBrowser: (url: string) => void, endpoints: OpenAiEndpoints = OPENAI) {
    this.safe = safe
    this.openBrowser = openBrowser
    this.endpoints = endpoints
  }

  private load(): Saved {
    if (!this.saved) {
      try {
        this.saved = { ...NOBODY, ...JSON.parse(this.safe.read() ?? '{}') }
      } catch {
        // Encrypted for another user or computer.
        this.saved = { ...NOBODY }
      }
    }
    return this.saved!
  }

  private save(change: Partial<Saved>): void {
    const next = { ...this.load(), ...change }
    this.safe.write(JSON.stringify(next))
    this.saved = next
  }

  status(): ChatGptStatus {
    const { refreshToken, scopes, email, name } = this.load()
    const signedIn = refreshToken !== ''
    return { signedIn, plan: signedIn && scopes.includes(PLAN_SCOPE), who: email || name }
  }

  // Requests

  private async request(url: string, init: RequestInit = {}, signal?: AbortSignal): Promise<Response> {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT)
    try {
      return await fetch(url, { ...init, signal: signal ? AbortSignal.any([signal, timeout]) : timeout })
    } catch (error) {
      if (signal?.aborted) throw signal.reason
      if (timeout.aborted) throw new Error("OpenAI didn't answer in time. Try again.")
      throw new Error(`Couldn't reach OpenAI. Check the internet connection. (${((error as Error).cause as Error)?.message ?? (error as Error).message})`)
    }
  }

  private async tokens(form: Record<string, string>, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const response = await this.request(`${this.endpoints.issuer}/api/accounts/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams(form).toString()
    }, signal)
    const json: any = await response.json().catch(() => ({}))
    if (!response.ok) {
      const code = text(json.error) || text(json.error?.code)
      const said = text(json.error_description) || text(json.error?.message)
      throw new SignInError(`OpenAI turned the sign-in down (${[response.status, code].filter(Boolean).join(' ')})${said ? `: ${said}` : '.'}`, code)
    }
    if (!text(json.access_token)) throw new Error('OpenAI sent no access token.')
    return json
  }

  private hold(json: Record<string, unknown>): string {
    const seconds = Number(json.expires_in) > 0 ? Number(json.expires_in) : 3600
    const token = json.access_token as string
    this.access = { token, until: Date.now() + Math.max(seconds - 120, seconds / 2) * 1000 }
    return token
  }

  /** OpenAI's signing keys rotate, so they are fetched again when a token names an unknown one. */
  private async signingKey(kid: string, signal: AbortSignal) {
    for (const fresh of [false, true]) {
      if (fresh || !this.keys || Date.now() - this.keys.at > 3_600_000) {
        const response = await this.request(`${this.endpoints.issuer}/.well-known/jwks.json`, {}, signal)
        if (!response.ok) throw new Error(`Couldn't get OpenAI's signing keys (${response.status}).`)
        const json: any = await response.json()
        this.keys = { list: Array.isArray(json.keys) ? json.keys : [], at: Date.now() }
      }
      const key = this.keys.list.find((k) => k.kid === kid && k.kty === 'RSA' && (!k.alg || k.alg === 'RS256') && (!k.use || k.use === 'sig'))
      if (key) return createPublicKey({ key, format: 'jwk' })
    }
    throw new Error("The sign-in is signed with a key that OpenAI doesn't publish.")
  }

  /** The ID token's claims, once its signature, issuer, audience, times and nonce are right. */
  private async verified(idToken: string, clientId: string, nonce: string, signal: AbortSignal): Promise<Record<string, unknown>> {
    const [head = '', payload = '', signature = ''] = idToken.split('.')
    let header, claims
    try {
      header = JSON.parse(Buffer.from(head, 'base64url').toString())
      claims = JSON.parse(Buffer.from(payload, 'base64url').toString())
    } catch {
      throw new Error('OpenAI sent no valid ID token.')
    }
    if (header.alg !== 'RS256' || !text(header.kid)) throw new Error('The sign-in is not signed as expected.')
    const key = await this.signingKey(header.kid, signal)
    if (!verify('RSA-SHA256', Buffer.from(`${head}.${payload}`), key, Buffer.from(signature, 'base64url'))) throw new Error("The sign-in's signature is wrong.")
    const now = Date.now() / 1000
    if (claims.iss !== this.endpoints.issuer) throw new Error('The sign-in comes from the wrong issuer.')
    if (![claims.aud].flat().includes(clientId)) throw new Error('The sign-in is for another app.')
    if (!(Number(claims.exp) > now - LEEWAY) || Number(claims.iat) > now + LEEWAY) throw new Error("The sign-in's time is wrong. Check this computer's clock.")
    if (claims.nonce !== nonce) throw new Error('The answer belongs to another sign-in. Try again.')
    if (!text(claims.sub)) throw new Error('The sign-in names no account.')
    return claims
  }

  // Signing in

  /** Opens the browser and resolves when the sign-in is done. While one waits, asking again shows its page again. */
  signIn(another = false): Promise<void> {
    if (this.pending) {
      if (this.pending.url) this.openBrowser(this.pending.url)
      return this.pending.done
    }
    const controller = new AbortController()
    const attempt = { url: '', done: Promise.resolve(), cancel: () => controller.abort(new Error('Signing in was cancelled.')) }
    const timer = setTimeout(() => controller.abort(new Error('Nobody finished signing in within 5 minutes. Try again.')), SIGN_IN_TIMEOUT)
    this.pending = attempt
    attempt.done = this.attempt(another, controller.signal, (url) => {
      attempt.url = url
      this.openBrowser(url)
    }).finally(() => {
      clearTimeout(timer)
      this.pending = null
    })
    return attempt.done
  }

  cancelSignIn(): void {
    this.pending?.cancel()
  }

  private async attempt(another: boolean, signal: AbortSignal, show: (url: string) => void): Promise<void> {
    if (!this.load().hostId) this.save({ hostId: `urn:uuid:${randomUUID()}` })
    const saved = this.load()
    const returning = saved.clientId !== '' && !another
    const clientId = returning ? saved.clientId : NEW_CLIENT
    const server = createServer()
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', resolve)
      })
      const redirectUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}/auth/callback`
      const [state, nonce, verifier] = [random(), random(), random()]
      const query = new URLSearchParams({
        client_id: clientId, ext_agent_host_id: saved.hostId, response_type: 'code', redirect_uri: redirectUri,
        scope: SCOPES, resource: this.endpoints.api, state, nonce, code_challenge_method: 'S256', code_challenge: sha256(verifier),
        ...(!returning && { agent_name_hint: APP_NAME }),
        ...(returning && saved.idToken && { id_token_hint: saved.idToken }),
        ...(returning && saved.email && { login_hint: saved.email }),
        // Plan use was turned down last time: ask for it again.
        ...(returning && saved.scopes.length > 0 && !saved.scopes.includes(PLAN_SCOPE) && { prompt: 'consent' })
      })
      const answered = this.callback(server, state, signal)
      show(`${this.endpoints.issuer}/api/accounts/authorize?${query}`)
      const { answer, reply } = await answered
      try {
        await this.finish(answer, { returning, clientId, redirectUri, verifier, nonce }, signal)
        reply(200, 'Signed in', 'You can close this tab and go back to your mail.')
      } catch (error) {
        reply(400, "Couldn't sign in", (error as Error).message)
        throw error
      }
    } finally {
      server.close()
      server.closeIdleConnections()
    }
  }

  /** Waits for the browser to come back. Anything that isn't this sign-in's answer is turned away. */
  private callback(server: Server, state: string, signal: AbortSignal) {
    return new Promise<{ answer: URLSearchParams; reply(status: number, title: string, body: string): void }>((resolve, reject) => {
      const stop = () => reject(signal.reason)
      signal.addEventListener('abort', stop, { once: true })
      const send = (response: ServerResponse) => (status: number, title: string, body: string) =>
        void response.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close' }).end(callbackPage(title, body))
      server.on('request', (request, response) => {
        const url = new URL(request.url ?? '/', 'http://127.0.0.1')
        const reply = send(response)
        if (request.method !== 'GET' || url.pathname !== '/auth/callback') return reply(404, 'Not here', 'This address is only for signing in.')
        if (url.searchParams.get('state') !== state) return reply(400, 'This sign-in is out of date', 'Start again from Settings in the mail app.')
        signal.removeEventListener('abort', stop)
        resolve({ answer: url.searchParams, reply })
      })
    })
  }

  private async finish(
    answer: URLSearchParams,
    { returning, clientId, redirectUri, verifier, nonce }: { returning: boolean; clientId: string; redirectUri: string; verifier: string; nonce: string },
    signal: AbortSignal
  ): Promise<void> {
    const [error, code, given] = [answer.get('error'), answer.get('code'), answer.get('client_id')]
    if (error === 'access_denied') throw new Error("You didn't allow this app to use your ChatGPT plan. Try again, or use an OpenAI API key.")
    if (error) throw new Error(`OpenAI turned the sign-in down: ${answer.get('error_description') || error}`)
    if (!code) throw new Error('OpenAI sent no authorization code.')
    if (returning ? given && given !== clientId : !given || given === NEW_CLIENT) throw new Error("OpenAI didn't finish registering this app. Try again.")
    const issued = returning ? clientId : given!

    let json: Record<string, unknown>
    try {
      json = await this.tokens({ grant_type: 'authorization_code', client_id: issued, code, code_verifier: verifier, redirect_uri: redirectUri, resource: this.endpoints.api }, signal)
    } catch (error) {
      if ((error as SignInError).code === 'invalid_grant') throw new Error('The sign-in took too long or was already used. Try again.')
      throw error
    }
    const claims = await this.verified(text(json.id_token), issued, nonce, signal)
    const saved = this.load()
    if (returning && saved.subject && claims.sub !== saved.subject) {
      throw new Error(`That is a different ChatGPT account from ${saved.email || 'the earlier one'}. To change it, choose "Use another account".`)
    }
    this.save({
      clientId: issued, subject: claims.sub as string, email: text(claims.email), name: text(claims.name),
      scopes: (text(json.scope) || answer.get('scope') || '').split(/\s+/).filter(Boolean),
      idToken: json.id_token as string, refreshToken: text(json.refresh_token)
    })
    this.hold(json)
    this.known = null
  }

  // Using the sign-in

  /** One refresh at a time: two would race for the refresh token, which changes with each use. */
  accessToken(signal?: AbortSignal): Promise<string> {
    if (this.access && this.access.until > Date.now()) return Promise.resolve(this.access.token)
    this.refreshing ??= this.refresh().finally(() => { this.refreshing = null })
    signal?.throwIfAborted()
    return this.refreshing
  }

  private async refresh(): Promise<string> {
    const { clientId, refreshToken } = this.load()
    if (!clientId || !refreshToken) throw new Error('Sign in with ChatGPT in Settings.')
    try {
      const json = await this.tokens({ grant_type: 'refresh_token', client_id: clientId, refresh_token: refreshToken, resource: this.endpoints.api })
      this.save({
        refreshToken: text(json.refresh_token) || refreshToken,
        ...(text(json.id_token) && { idToken: json.id_token as string }),
        ...(text(json.scope).trim() && { scopes: text(json.scope).split(/\s+/).filter(Boolean) })
      })
      return this.hold(json)
    } catch (error) {
      const { code } = error as SignInError
      if (code === 'invalid_client') this.forget({ clientId: '', subject: '' })
      else if (ENDED.has(code)) this.forget()
      else throw error
      throw new Error('Your ChatGPT sign-in has ended. Sign in again in Settings.')
    }
  }

  /** It stopped working before its time, such as after the person disconnected the app in ChatGPT. */
  dropAccessToken(): void {
    this.access = null
  }

  private forget(more: Partial<Saved> = {}): void {
    this.access = null
    this.known = null
    this.save({ refreshToken: '', idToken: '', ...more })
  }

  /** The models this account may use, in OpenAI's order. */
  async models(signal?: AbortSignal, fresh = false): Promise<AiModel[]> {
    if (!fresh && this.known && Date.now() - this.known.at < 600_000) return this.known.models
    const response = await this.request(`${this.endpoints.api}/models`, { headers: { Authorization: `Bearer ${await this.accessToken(signal)}` } }, signal)
    if (response.status === 401) this.dropAccessToken()
    const json: any = await response.json().catch(() => ({}))
    if (!response.ok) {
      throw new Error(`ChatGPT didn't list its models (${response.status})${text(json.error?.message ?? json.detail) && `: ${json.error?.message ?? json.detail}`}`)
    }
    const models = (Array.isArray(json.models) ? json.models : [])
      .filter((m: any) => text(m?.slug) && m.visibility === 'list')
      .map((m: any) => ({ id: m.slug, name: text(m.display_name) || m.slug }))
    this.known = { models, at: Date.now() }
    return models
  }

  /** Ends the sign-in at OpenAI too. Resolves to false when OpenAI couldn't be told. */
  async signOut(): Promise<boolean> {
    this.cancelSignIn()
    const { refreshToken, clientId } = this.load()
    this.forget()
    if (!refreshToken) return true
    try {
      const discovery: any = await (await this.request(`${this.endpoints.issuer}/.well-known/openid-configuration`)).json()
      const endpoint = text(discovery.revocation_endpoint)
      if (!endpoint.startsWith(`${this.endpoints.issuer}/`)) return false
      const response = await this.request(endpoint, {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: refreshToken, token_type_hint: 'refresh_token', client_id: clientId }).toString()
      })
      return response.ok
    } catch {
      return false
    }
  }
}
