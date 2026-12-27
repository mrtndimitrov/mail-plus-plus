import { AI_METHODS, type AiChange, type AiCheck, type AiKeys, type AiMethod, type AiSettings, type AiSetup, MAX_PROMPT } from '../shared/types.ts'
import { Ai, type AiAnswer, type AiEndpoints, type AiRequest } from './ai.ts'
import { claudeProfile, startClaudeSignIn } from './ant.ts'
import { ChatGpt } from './chatgpt.ts'
import type { PasswordVault } from './mail.ts'
import { DEFAULT_PROMPT, DEFAULT_REPLY_PROMPT } from './prompts.ts'
import type { Store } from './store.ts'

const CHECK_TIMEOUT = 15_000
const ASK_TIMEOUT = 2 * 60_000

const DEFAULTS: AiSettings = {
  length: 'standard', language: '', prompt: '', replyPrompt: '',
  chatgpt: { auth: 'account', model: '', keyModel: '', rulesModel: '', keyRulesModel: '' },
  claude: { auth: 'signin', model: '', rulesModel: '' },
  vllm: { url: '', model: '', rulesModel: '' }
}

interface Options {
  openBrowser(url: string): void
  /** Where the app brings its own copies of Anthropic's sign-in tool. */
  ant?: string[]
  endpoints?: AiEndpoints
}

/** The AI services as the person set them up: their settings, keys and sign-ins. */
export class Services {
  private store: Store
  private vault: PasswordVault
  private options: Options
  private chatGpt: ChatGpt
  private ai: Ai

  constructor(store: Store, vault: PasswordVault, options: Options) {
    this.store = store
    this.vault = vault
    this.options = options
    this.chatGpt = new ChatGpt({ read: () => this.secret('chatgpt-account'), write: (text) => this.setSecret('chatgpt-account', text) },
      options.openBrowser, options.endpoints?.openai)
    this.ai = new Ai(this.chatGpt, options.endpoints)
  }

  private secret(name: string): string | null {
    const sealed = this.store.aiValue(name)
    if (!sealed) return null
    try {
      return this.vault.decrypt(sealed)
    } catch {
      // Encrypted for another user or computer.
      return null
    }
  }

  private setSecret(name: string, text: string): void {
    this.store.setAiValue(name, text ? this.vault.encrypt(text) : null)
  }

  settings(): AiSettings {
    const bytes = this.store.aiValue('settings')
    if (!bytes) return DEFAULTS
    const saved: Partial<AiSettings> = JSON.parse(new TextDecoder().decode(bytes))
    return {
      ...DEFAULTS, ...saved,
      chatgpt: { ...DEFAULTS.chatgpt, ...saved.chatgpt }, claude: { ...DEFAULTS.claude, ...saved.claude }, vllm: { ...DEFAULTS.vllm, ...saved.vllm }
    }
  }

  keys = (): AiKeys => Object.fromEntries(AI_METHODS.map((m) => [m, this.secret(`key:${m}`) ?? '']))

  setup(): AiSetup {
    const keys = this.keys()
    return {
      settings: this.settings(), keys: { chatgpt: !!keys.chatgpt, claude: !!keys.claude, vllm: !!keys.vllm },
      defaultPrompt: DEFAULT_PROMPT, defaultReplyPrompt: DEFAULT_REPLY_PROMPT, chatgpt: this.chatGpt.status(), claudeSignedIn: claudeProfile() !== null
    }
  }

  change({ settings, keys }: AiChange): void {
    const [prompt, replyPrompt] = [settings.prompt.trim(), settings.replyPrompt.trim()]
    if (Math.max(prompt.length, replyPrompt.length) > MAX_PROMPT) throw new Error(`The prompt can have up to ${MAX_PROMPT} characters.`)
    const next: AiSettings = {
      ...settings, prompt: prompt === DEFAULT_PROMPT ? '' : prompt, replyPrompt: replyPrompt === DEFAULT_REPLY_PROMPT ? '' : replyPrompt,
      language: settings.language.replace(/[^\p{L}\p{M} ()'-]/gu, '').trim().slice(0, 40),
      vllm: { ...settings.vllm, url: settings.vllm.url.trim() }
    }
    for (const method of AI_METHODS) {
      const key = keys[method]
      if (key !== undefined) this.setSecret(`key:${method}`, key.trim())
    }
    this.store.setAiValue('settings', new TextEncoder().encode(JSON.stringify(next)))
  }

  /** Tries a service with settings that may not be saved yet. */
  async check(method: AiMethod, { settings, keys }: AiChange): Promise<AiCheck> {
    const signal = AbortSignal.timeout(CHECK_TIMEOUT)
    const given = Object.fromEntries(Object.entries(keys).map(([m, key]) => [m, key.trim()]))
    try {
      return await this.ai.check(method, settings, { ...this.keys(), ...given }, signal)
    } catch (error) {
      return { good: false, text: signal.aborted ? 'No answer within 15 seconds.' : (error as Error).message, models: [], standard: '' }
    }
  }

  async signIn(method: 'chatgpt' | 'claude', another = false): Promise<void> {
    if (method === 'claude') await startClaudeSignIn(this.options.ant ?? [])
    else await this.chatGpt.signIn(another)
  }

  cancelSignIn = () => this.chatGpt.cancelSignIn()
  signOut = () => this.chatGpt.signOut()

  /** Whether the person's ChatGPT plan pays. */
  usesPlan = (method: AiMethod) => this.ai.usesPlan(method, this.settings())

  write(method: AiMethod, request: AiRequest): Promise<AiAnswer> {
    return this.ai.run(method, this.settings(), this.keys(), request)
  }

  /** A short answer from the model chosen for rules. */
  async ask(method: AiMethod, system: string, user: string, signal: AbortSignal): Promise<string> {
    const { chatgpt, claude, vllm, ...rest } = this.settings()
    const settings: AiSettings = {
      ...rest,
      chatgpt: { ...chatgpt, model: chatgpt.rulesModel || chatgpt.model, keyModel: chatgpt.keyRulesModel || chatgpt.keyModel },
      claude: { ...claude, model: claude.rulesModel || claude.model },
      vllm: { ...vllm, model: vllm.rulesModel || vllm.model }
    }
    const timeout = AbortSignal.timeout(ASK_TIMEOUT)
    let answer = ''
    try {
      await this.ai.run(method, settings, this.keys(), {
        system, user, effort: 'low', signal: AbortSignal.any([signal, timeout]),
        onText: (text) => { answer += text }, onRestart: () => { answer = '' }
      })
    } catch (error) {
      if (timeout.aborted && !signal.aborted) throw new Error("The AI service didn't answer within 2 minutes.")
      throw error
    }
    return answer
  }
}
