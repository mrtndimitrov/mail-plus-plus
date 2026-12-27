import Anthropic from '@anthropic-ai/sdk'
import type { AiCheck, AiKeys, AiMethod, AiModel, AiSettings } from '../shared/types.ts'
import { claudeProfile } from './ant.ts'
import { type ChatGpt, OPENAI, type OpenAiEndpoints } from './chatgpt.ts'

/**
 * Three ways to a language model:
 * - ChatGPT, with the person's plan or an OpenAI API key (the Responses API)
 * - Claude, with a Claude Console sign-in or an Anthropic API key (Anthropic's library)
 * - a vLLM server, or another with an OpenAI-compatible API (Chat Completions)
 */
export interface AiRequest {
  system: string
  user: string
  signal: AbortSignal
  /** How much Claude thinks first. Medium when left out. */
  effort?: 'low' | 'medium'
  onText(text: string): void
  /** Forget the text so far: another model starts again. */
  onRestart(): void
}

export interface AiAnswer {
  /** The name of the model that answered. */
  model: string
  /** A word on the result, such as that it was cut short. */
  note: string
}

export interface AiEndpoints {
  openai: OpenAiEndpoints
  /** Undefined for Anthropic's own. */
  anthropic?: string
}

const CLAUDE = { id: 'claude-opus-5-6', name: 'Claude Opus 5.6' }
/** Covers the summary and Claude's thinking before it. */
const CLAUDE_MAX_TOKENS = 64_000
/** These take Anthropic's "fallbacks": when the model declines, another one answers the same request. */
const CLAUDE_FALLBACKS = /^claude-(opus-5(-[56])?|sonnet-5-[56]|fable-5-[12]|mythos-5-[12])$/
const CUT_SHORT = 'It was cut short at the length limit.'
/** OpenAI models that don't write text. */
const NOT_TEXT = /audio|realtime|transcribe|tts|image|search|embedding|moderation|instruct|codex|computer|dall-e|whisper|davinci|babbage|sora/i

/** The model refused to deal with this text. Asking again doesn't help. */
export class Declined extends Error {}

/** `retry` means that trying again shortly can help. */
class AiError extends Error {
  retry: boolean
  constructor(message: string, retry = false) {
    super(message)
    this.retry = retry
  }
}

/** The vLLM server's address as the base of its API: "http://host:8000" becomes "http://host:8000/v1". */
export function vllmBase(address: string): string {
  const text = address.trim()
  if (!text) throw new Error("Enter the vLLM server's address in Settings.")
  const url = URL.parse(/^[a-z][a-z\d+.-]*:\/\//i.test(text) ? text : `http://${text}`)
  if (!url || !/^https?:$/.test(url.protocol)) throw new Error(`"${text}" isn't a web address. Check the vLLM server in Settings.`)
  const base = `${url.origin}${url.pathname.replace(/\/+$/, '')}`
  return base.endsWith('/v1') ? base : `${base}/v1`
}

async function connect(who: string, url: string, init: RequestInit, signal: AbortSignal): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal })
  } catch (error) {
    signal.throwIfAborted()
    const cause = (error as Error).cause as (Error & { code?: string }) | undefined
    const { host, origin } = new URL(url)
    if (cause?.code === 'ECONNREFUSED') throw new Error(`Nothing is answering at ${origin}. Is ${who} running there?`)
    if (cause?.code === 'ENOTFOUND' || cause?.code === 'EAI_AGAIN') throw new Error(`Couldn't find ${host}. Check the address and the network.`)
    throw new Error(`Couldn't reach ${who}: ${cause?.message ?? (error as Error).message}`)
  }
}

interface Failure { status: number; code: string; message: string }

/** Each service words its refusals differently. */
async function failure(response: Response): Promise<Failure> {
  const body = (await response.text().catch(() => '')).trim()
  let code = ''
  let message: unknown = body
  try {
    const json = JSON.parse(body)
    const inner = json.error ?? json
    code = typeof inner.code === 'string' ? inner.code : ''
    message = typeof inner === 'string' ? inner : inner.message ?? json.detail ?? json.message ?? body
  } catch { /* Plain text, or nothing. */ }
  const said = (typeof message === 'string' ? message : JSON.stringify(message)).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
  return { status: response.status, code, message: said.slice(0, 400) }
}

/** The data of each server-sent event, as it comes. */
export async function* serverEvents(body: AsyncIterable<Uint8Array>): AsyncGenerator<any> {
  const decoder = new TextDecoder()
  let rest = ''
  let data: string[] = []
  const read = function* (line: string) {
    if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''))
    if (line !== '' || data.length === 0) return
    const text = data.join('\n')
    data = []
    if (text === '[DONE]') return
    try {
      yield JSON.parse(text)
    } catch { /* Not meant for us. */ }
  }
  for await (const chunk of body) {
    rest += decoder.decode(chunk, { stream: true })
    // A "\r" at the very end may be half of a "\r\n".
    const lines = rest.split(/\r\n|\n|\r(?!$)/)
    rest = lines.pop()!
    for (const line of lines) yield* read(line)
  }
  for (const line of [...rest.split(/\r\n|\n|\r/), '']) yield* read(line)
}

/** Some models served by vLLM first think aloud between <think> tags. That part isn't the answer. */
export function withoutThinking(onText: (text: string) => void): { add(text: string): void; end(): void } {
  let state: 'start' | 'thinking' | 'answer' = 'start'
  let held = ''
  const pass = (text: string) => {
    state = 'answer'
    held = ''
    if (text) onText(text)
  }
  return {
    add(text) {
      if (state === 'answer') return onText(text)
      held += text
      if (state === 'start') {
        const start = held.trimStart()
        if (start.length < 7 && '<think>'.startsWith(start)) return
        if (!start.startsWith('<think>')) return pass(held)
        state = 'thinking'
      }
      const end = held.indexOf('</think>')
      if (end >= 0) pass(held.slice(end + 8).trimStart())
    },
    end: () => { if (state === 'start') pass(held) }
  }
}

function openAiError({ status, code, message }: Failure): AiError {
  if (status === 401) return new AiError('OpenAI refused the API key. Check it in Settings.')
  if (code === 'insufficient_quota') return new AiError('The OpenAI account has no credit left.')
  if (status === 429) return new AiError('Too many requests to OpenAI just now. Try again in a minute.', true)
  if (code === 'model_not_found') return new AiError('OpenAI has no model by that name for this key. Choose another in Settings.')
  return new AiError(`OpenAI answered with an error (${status})${message && `: ${message}`}`)
}

function planError({ status, code, message }: Failure): AiError {
  const ref = ` (${[status, code].filter(Boolean).join(' ')})`
  switch (code) {
    case 'subscription_sharing_usage_limit_exceeded':
      return new AiError(`You've reached a usage limit: your ChatGPT plan's, or the one set for this app in ChatGPT's usage settings.${ref}`)
    case 'subscription_sharing_user_not_eligible':
      return new AiError(`Your ChatGPT plan or workspace doesn't let other apps use it. Use an OpenAI API key instead.${ref}`)
    case 'subscription_sharing_usage_unavailable':
    case 'subscription_sharing_user_unavailable':
      return new AiError(`ChatGPT couldn't check your plan just now. Try again in a minute.${ref}`, true)
    case 'subscription_sharing_unsupported_capability':
      return new AiError(`Your ChatGPT plan can't be used with this model. Choose another in Settings.${ref}`)
    case 'chatpass_v2_scope_not_authorized':
    case 'chatpass_v2_invalid_authorization_context':
      return new AiError(`This app may not use your ChatGPT plan. Sign in again in Settings to allow it.${ref}`)
  }
  if (status === 401 || code === 'subscription_sharing_invalid_user') return new AiError(`ChatGPT didn't accept the sign-in. Sign in again in Settings.${ref}`)
  if (status === 429) return new AiError(`Too many requests to ChatGPT just now. Try again later.${ref}`)
  return new AiError(`ChatGPT answered with an error${message && `: ${message}`}${ref}`, status === 503)
}

function vllmError({ status, message }: Failure, base: string): AiError {
  if (status === 401) return new AiError('The vLLM server wants an API key, or another one. Check it in Settings.')
  if (status === 404) return new AiError(`${base} doesn't look like an OpenAI-compatible server. Check the address in Settings.`)
  return new AiError(`The vLLM server answered with an error (${status})${message && `: ${message}`}`)
}

function claudeError(error: unknown, signedIn: boolean): Error {
  if (!(error instanceof Error)) return new Error(String(error))
  const said = error.message.replace(/\s+/g, ' ')
  const signIn = 'Sign in to the Claude Console again in Settings.'
  if (error instanceof Anthropic.AuthenticationError) return new Error(signedIn ? signIn : 'Claude refused the API key. Check it in Settings.')
  if (error instanceof Anthropic.CredentialsError) return new Error(`${signIn} (${said})`)
  if (/credit balance is too low/i.test(said)) return new Error('The Claude Console organization has no credits left. Add some under Billing at platform.claude.com.')
  if (error instanceof Anthropic.NotFoundError) return new Error('Claude has no model by that name. Choose another in Settings.')
  if (error instanceof Anthropic.RateLimitError) return new Error('Too many requests to Claude just now. Try again in a minute.')
  if (error instanceof Anthropic.OverloadedError) return new Error('Claude is overloaded just now. Try again in a minute.')
  if (error instanceof Anthropic.APIConnectionTimeoutError) return new Error("Claude didn't answer in time. Try again.")
  if (error instanceof Anthropic.APIConnectionError) return new Error("Couldn't reach Claude. Check the internet connection.")
  if (error instanceof Anthropic.APIError) return new Error(`Claude answered with an error: ${said}`)
  return error
}

export class Ai {
  private chatGpt: ChatGpt
  private endpoints: AiEndpoints

  constructor(chatGpt: ChatGpt, endpoints: AiEndpoints = { openai: OPENAI }) {
    this.chatGpt = chatGpt
    this.endpoints = endpoints
  }

  /** Whether the person's ChatGPT plan pays, which OpenAI asks apps to show. */
  usesPlan = (method: AiMethod, settings: AiSettings) => method === 'chatgpt' && settings.chatgpt.auth === 'account'

  run(method: AiMethod, settings: AiSettings, keys: AiKeys, request: AiRequest): Promise<AiAnswer> {
    if (method === 'chatgpt') return this.runChatGpt(settings.chatgpt, keys.chatgpt ?? '', request)
    if (method === 'claude') return this.runClaude(settings.claude, keys.claude ?? '', request)
    return this.runVllm(settings.vllm, keys.vllm ?? '', request)
  }

  /** Can the service be reached, and which models does it offer? */
  async check(method: AiMethod, settings: AiSettings, keys: AiKeys, signal: AbortSignal): Promise<AiCheck> {
    const good = (text: string, models: AiModel[], standard = models[0]?.name ?? ''): AiCheck => ({ good: true, text, models, standard })
    if (method === 'chatgpt' && settings.chatgpt.auth === 'key') {
      const models = await this.openAiModels(keys.chatgpt ?? '', signal)
      return good('Connected to OpenAI.', models, newestGpt(models)?.name)
    }
    if (method === 'chatgpt') {
      this.requirePlan()
      return good('Connected to ChatGPT.', await this.chatGpt.models(signal, true))
    }
    if (method === 'claude') {
      const signedIn = settings.claude.auth === 'signin'
      const client = this.claude(settings.claude, keys.claude ?? '', 0)
      try {
        const models: AiModel[] = []
        for await (const m of client.models.list({ limit: 100 }, { signal })) {
          models.push({ id: m.id, name: m.display_name || m.id })
          if (models.length >= 200) break
        }
        return good('Connected to Claude.', models, CLAUDE.name)
      } catch (error) {
        signal.throwIfAborted()
        throw claudeError(error, signedIn)
      }
    }
    const models = await this.vllmModels(settings.vllm.url, keys.vllm ?? '', signal)
    return good(`Connected to ${new URL(vllmBase(settings.vllm.url)).host}.`, models)
  }

  // ChatGPT

  private requirePlan(): void {
    const { signedIn, plan } = this.chatGpt.status()
    if (!signedIn) throw new Error('Sign in with ChatGPT in Settings, or use an OpenAI API key.')
    if (!plan) throw new Error('This app may not use your ChatGPT plan. Sign in again in Settings to allow it, or use an OpenAI API key.')
  }

  private async openAiModels(key: string, signal: AbortSignal): Promise<AiModel[]> {
    if (!key) throw new Error('Enter your OpenAI API key in Settings.')
    const response = await connect('OpenAI', `${this.endpoints.openai.api}/models`, { headers: { Authorization: `Bearer ${key}` } }, signal)
    if (!response.ok) throw openAiError(await failure(response))
    const { data = [] } = await response.json() as { data?: { id: string; created?: number }[] }
    const models = data.filter((m) => /^(gpt-|o\d|chatgpt-)/.test(m.id) && !NOT_TEXT.test(m.id))
      .sort((a, b) => (b.created ?? 0) - (a.created ?? 0)).map((m) => ({ id: m.id, name: m.id }))
    if (models.length === 0) throw new Error("This OpenAI key can't use any text model.")
    return models
  }

  private async runChatGpt(conf: AiSettings['chatgpt'], key: string, { system, user, signal, onText }: AiRequest): Promise<AiAnswer> {
    const plan = conf.auth === 'account'
    if (plan) this.requirePlan()
    const models = plan ? await this.chatGpt.models(signal) : []
    const model = plan ? conf.model || models[0]?.id : conf.keyModel || newestGpt(await this.openAiModels(key, signal))?.id
    if (!model) throw new Error('ChatGPT lists no models for your account.')
    if (!plan && !key) throw new Error('Enter your OpenAI API key in Settings.')
    const explain = plan ? planError : openAiError

    let response: Response
    for (let attempt = 1; ; attempt++) {
      const token = plan ? await this.chatGpt.accessToken(signal) : key
      response = await connect('OpenAI', `${this.endpoints.openai.api}/responses`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify({ model, instructions: system, input: [{ role: 'user', content: user }], store: false, stream: true })
      }, signal)
      if (response.ok) break
      const error = explain(await failure(response))
      if (plan && response.status === 401 && attempt === 1) this.chatGpt.dropAccessToken()
      else if (!error.retry || attempt >= 3) throw error
      else await new Promise((resolve) => setTimeout(resolve, 3000 * attempt))
      signal.throwIfAborted()
    }

    for await (const event of serverEvents(response.body!)) {
      if (event.type === 'response.output_text.delta') onText(String(event.delta))
      else if (event.type === 'response.completed' || event.type === 'response.incomplete') {
        const used = event.response?.model ?? model
        return { model: models.find((m) => m.id === used)?.name ?? used, note: event.type === 'response.completed' ? '' : CUT_SHORT }
      } else if (event.type === 'response.failed' || event.type === 'error') {
        const { code, message } = event.response?.error ?? event.error ?? event
        throw explain({ status: response.status, code: code ?? '', message: message ?? '' })
      }
    }
    throw new Error('The answer broke off before the end. Try again.')
  }

  // Claude

  private claude(conf: AiSettings['claude'], key: string, maxRetries = 2): Anthropic {
    const options = { maxRetries, ...(this.endpoints.anthropic && { baseURL: this.endpoints.anthropic }) }
    // Naming the credentials keeps those in the environment from taking their place.
    if (conf.auth === 'key') {
      if (!key) throw new Error('Enter your Anthropic API key in Settings.')
      return new Anthropic({ ...options, apiKey: key })
    }
    const profile = claudeProfile()
    if (!profile) throw new Error('Sign in to the Claude Console in Settings, or use an Anthropic API key.')
    return new Anthropic({ ...options, profile })
  }

  private async runClaude(conf: AiSettings['claude'], key: string, { system, user, signal, effort = 'medium', onText, onRestart }: AiRequest): Promise<AiAnswer> {
    const client = this.claude(conf, key)
    const model = conf.model || CLAUDE.id
    try {
      const info = await client.models.retrieve(model, {}, { signal })
      const request = {
        model, system, max_tokens: Math.min(CLAUDE_MAX_TOKENS, info.max_tokens || CLAUDE_MAX_TOKENS),
        messages: [{ role: 'user' as const, content: user }],
        ...(info.capabilities?.effort?.supported && { output_config: { effort } })
      }
      const stream = CLAUDE_FALLBACKS.test(model)
        ? client.beta.messages.stream({ ...request, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' }, { signal })
        : client.messages.stream(request, { signal })
      for await (const event of stream) {
        if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') onText(event.delta.text)
        // The model declined part way and another starts again.
        else if (event.type === 'content_block_start' && event.content_block.type === 'fallback') onRestart()
      }
      const message = await stream.finalMessage()
      if (message.stop_reason === 'refusal') {
        onRestart()
        throw new Declined('Claude declined to read this message.')
      }
      const used = message.model === model ? info.display_name : message.model
      return { model: used || model, note: message.stop_reason === 'max_tokens' ? CUT_SHORT : '' }
    } catch (error) {
      signal.throwIfAborted()
      throw claudeError(error, conf.auth === 'signin')
    }
  }

  // vLLM

  private async vllmModels(url: string, key: string, signal: AbortSignal): Promise<AiModel[]> {
    const base = vllmBase(url)
    const response = await connect('the vLLM server', `${base}/models`, { headers: key ? { Authorization: `Bearer ${key}` } : {} }, signal)
    if (!response.ok) throw vllmError(await failure(response), base)
    const { data } = (await response.json().catch(() => ({}))) as { data?: { id: string }[] }
    const models = (data ?? []).map((m) => ({ id: m.id, name: m.id }))
    if (models.length === 0) throw new Error('The vLLM server lists no models.')
    return models
  }

  private async runVllm(conf: AiSettings['vllm'], key: string, { system, user, signal, onText }: AiRequest): Promise<AiAnswer> {
    const base = vllmBase(conf.url)
    const model = conf.model || (await this.vllmModels(conf.url, key, signal))[0]!.id
    const response = await connect('the vLLM server', `${base}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', ...(key && { Authorization: `Bearer ${key}` }) },
      body: JSON.stringify({ model, messages: [{ role: 'system', content: system }, { role: 'user', content: user }], stream: true })
    }, signal)
    if (!response.ok) throw vllmError(await failure(response), base)
    const answer = withoutThinking(onText)
    let finish = ''
    for await (const event of serverEvents(response.body!)) {
      if (event.error || event.object === 'error') throw new Error(`The vLLM server stopped: ${event.error?.message ?? event.message ?? 'no reason given'}`)
      const choice = event.choices?.[0]
      if (typeof choice?.delta?.content === 'string') answer.add(choice.delta.content)
      if (choice?.finish_reason) finish = choice.finish_reason
    }
    answer.end()
    if (!finish) throw new Error('The answer broke off before the end. Try again.')
    return { model, note: finish === 'length' ? CUT_SHORT : '' }
  }
}

/** The newest full GPT model, not a small one. */
const newestGpt = (models: AiModel[]) => models.find((m) => /^gpt-[\d.]+(-[a-z]+)?$/.test(m.id) && !/mini|nano/.test(m.id)) ?? models[0]
