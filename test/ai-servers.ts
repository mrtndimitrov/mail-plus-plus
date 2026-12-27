import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

type Handler = (request: { path: string; query: URLSearchParams; headers: IncomingMessage['headers']; body: string }, response: ServerResponse, base: string) => void

async function serve(handler: Handler) {
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', (d) => { body += d })
    request.on('end', () => {
      const url = new URL(request.url!, base)
      handler({ path: url.pathname, query: url.searchParams, headers: request.headers, body }, response, base)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { base, stop: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections() }) }
}

const json = (response: ServerResponse, value: unknown, status = 200) =>
  void response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value))

const events = (response: ServerResponse, list: { type: string; [more: string]: unknown }[]) => {
  response.writeHead(200, { 'Content-Type': 'text/event-stream' })
  for (const e of list) response.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
  response.end()
}

/** A vLLM server whose model thinks aloud first. `hold` keeps the answer from ending. */
export async function startVllm(options: { key?: string; answer?: string | ((request: any) => string); hold?: boolean; fail?: boolean } = {}) {
  const requests: any[] = []
  const server = await serve(({ path, headers, body }, response) => {
    if (options.key && headers.authorization !== `Bearer ${options.key}`) return json(response, { error: { message: 'Unauthorized' } }, 401)
    if (path === '/v1/models') return json(response, { data: [{ id: 'local/model-a' }, { id: 'local/model-b' }] })
    if (path !== '/v1/chat/completions') return json(response, { detail: 'Not Found' }, 404)
    requests.push(JSON.parse(body))
    if (options.fail) return json(response, { error: { message: 'Out of memory' } }, 500)
    const answer = typeof options.answer === 'function' ? options.answer(requests.at(-1)) : options.answer ?? 'Anna **confirms** the meeting.'
    const parts = ['<thi', 'nk>Let me see', '</think>\n\n', ...answer.match(/.{1,9}/gs)!]
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    for (const content of parts) response.write(`data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: null }] })}\r\n\r\n`)
    if (options.hold) return
    response.end(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\r\n\r\ndata: [DONE]\r\n\r\n`)
  })
  return { ...server, requests, options }
}

/** Anthropic's API. With `declines`, the first model hands over to another part way. */
export async function startClaude(options: { declines?: boolean } = {}) {
  const requests: { headers: IncomingMessage['headers']; body: any }[] = []
  const server = await serve(({ path, headers, body }, response) => {
    if (headers.authorization !== 'Bearer claude-key') return json(response, { type: 'error', error: { type: 'authentication_error', message: 'invalid api key' } }, 401)
    const model = (id: string) => ({ type: 'model', id, display_name: `Name of ${id}`, created_at: '2026-01-01T00:00:00Z', max_tokens: 128000, capabilities: { effort: { supported: true } } })
    if (path === '/v1/models') return json(response, { data: [model('claude-opus-5-6')], has_more: false, first_id: null, last_id: null })
    if (path.startsWith('/v1/models/')) return json(response, model(path.split('/').at(-1)!))
    requests.push({ headers, body: JSON.parse(body) })
    const text = (index: number, words: string) => [
      { type: 'content_block_start', index, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index, delta: { type: 'text_delta', text: words } },
      { type: 'content_block_stop', index }
    ]
    events(response, [
      { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-6', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
      ...(options.declines ? [
        ...text(0, 'Half an ans'),
        { type: 'content_block_start', index: 1, content_block: { type: 'fallback', from: { model: 'claude-opus-5-6' }, to: { model: 'claude-opus-4-8' } } },
        { type: 'content_block_stop', index: 1 }
      ] : []),
      ...text(options.declines ? 2 : 0, 'Written by Claude.'),
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } },
      { type: 'message_stop' }
    ])
  })
  return { ...server, requests }
}

/** OpenAI's API and its ChatGPT sign-in. `browser` does what a person would. */
export async function startOpenAi() {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const seen = { authorize: [] as URLSearchParams[], tokens: [] as URLSearchParams[], responses: [] as any[], revoked: [] as string[], refreshes: 0 }
  const state = { deny: false, badNonce: false, limit: false, subject: 'user-1', access: 'access-0' }
  let challenge = ''
  let nonce = ''
  const server = await serve(({ path, query, headers, body }, response, base) => {
    const idToken = (aud: string) => {
      const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
      const now = Math.floor(Date.now() / 1000)
      const text = `${part({ alg: 'RS256', kid: 'k1' })}.${part({ iss: base, aud, sub: state.subject, email: 'me@example.com', iat: now, exp: now + 600, nonce: state.badNonce ? 'other' : nonce })}`
      return `${text}.${sign('RSA-SHA256', Buffer.from(text), privateKey).toString('base64url')}`
    }
    if (path === '/.well-known/jwks.json') return json(response, { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' }] })
    if (path === '/.well-known/openid-configuration') return json(response, { revocation_endpoint: `${base}/revoke` })
    if (path === '/revoke') return seen.revoked.push(new URLSearchParams(body).get('token')!), json(response, {})
    if (path === '/api/accounts/authorize') {
      seen.authorize.push(query)
      challenge = query.get('code_challenge')!
      nonce = query.get('nonce')!
      const back = new URLSearchParams({ state: query.get('state')!, ...(state.deny ? { error: 'access_denied' } : { code: 'code-1', client_id: 'oaiapp_1' }) })
      return void response.writeHead(302, { Location: `${query.get('redirect_uri')}?${back}` }).end()
    }
    if (path === '/api/accounts/oauth/token') {
      const form = new URLSearchParams(body)
      seen.tokens.push(form)
      const refresh = form.get('grant_type') === 'refresh_token'
      if (refresh ? form.get('refresh_token') !== `refresh-${seen.refreshes}` : createHash('sha256').update(form.get('code_verifier')!).digest('base64url') !== challenge) return json(response, { error: 'invalid_grant' }, 400)
      if (refresh) seen.refreshes++
      state.access = `access-${seen.refreshes}`
      return json(response, { access_token: state.access, refresh_token: `refresh-${seen.refreshes}`, expires_in: 3600, scope: form.get('scope') ?? 'openid chatgpt.tokens.use.direct', id_token: idToken(form.get('client_id')!) })
    }
    const token = headers.authorization?.replace('Bearer ', '')
    if (token !== state.access && token !== 'openai-key') return json(response, { error: { message: 'Expired' } }, 401)
    if (path === '/v1/models') {
      return json(response, token === 'openai-key'
        ? { data: [{ id: 'gpt-4', created: 1 }, { id: 'gpt-9', created: 9 }, { id: 'gpt-9-mini', created: 10 }, { id: 'tts-1', created: 11 }] }
        : { models: [{ slug: 'plan-best', display_name: 'Plan Best', visibility: 'list' }, { slug: 'secret', visibility: 'hide' }] })
    }
    if (path !== '/v1/responses') return json(response, {}, 404)
    if (state.limit) return json(response, { error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'limit' } }, 429)
    const request = JSON.parse(body)
    seen.responses.push({ token, ...request })
    events(response, [
      { type: 'response.output_text.delta', delta: 'Written by ' }, { type: 'response.output_text.delta', delta: 'ChatGPT.' },
      { type: 'response.completed', response: { model: request.model } }
    ])
  })
  return { ...server, seen, state, endpoints: { issuer: server.base, api: `${server.base}/v1` } }
}
