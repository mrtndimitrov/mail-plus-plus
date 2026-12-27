import type { AiReply, MessageDetail, ReplyRequest } from '../shared/types.ts'
import { replyPrompt } from './prompts.ts'
import type { Services } from './services.ts'
import type { Store } from './store.ts'

const RUN_TIMEOUT = 10 * 60_000
/** More than any of the models reads at once. */
const MAX_TEXT = 1_500_000
const MAX_WISH = 4000

/** Writes answers to messages, for the person to check and send. */
export class Replies {
  private runs = new Map<string, { controller: AbortController; done: Promise<AiReply | null> }>()
  private store: Store
  private services: Services
  private message: (id: number) => Promise<MessageDetail>

  constructor(store: Store, services: Services, message: (id: number) => Promise<MessageDetail>) {
    this.store = store
    this.services = services
    this.message = message
  }

  /** One at a time for each window, known by its draft. Resolves to null when stopped. */
  write(draftId: string, request: ReplyRequest): Promise<AiReply | null> {
    const existing = this.runs.get(draftId)
    if (existing) return existing.done
    const controller = new AbortController()
    const done = this.run(request, controller.signal).finally(() => this.runs.delete(draftId))
    this.runs.set(draftId, { controller, done })
    return done
  }

  private async run({ messageId, wish, current }: ReplyRequest, stopped: AbortSignal): Promise<AiReply | null> {
    const timeout = AbortSignal.timeout(RUN_TIMEOUT)
    const signal = AbortSignal.any([stopped, timeout])
    try {
      if (wish.length > MAX_WISH) throw new Error(`What to say can have up to ${MAX_WISH} characters.`)
      const message = await this.message(messageId)
      signal.throwIfAborted()
      const account = this.store.account(message.accountId)
      if (!account || account.ai === 'off') throw new Error('AI is turned off for this account.')
      if (!message.text.trim() && !wish.trim()) throw new Error('This message has no text to answer. Write what the reply should say.')
      if (message.text.length + current.length > MAX_TEXT) throw new Error('This message is too long for an AI reply.')
      const plan = this.services.usesPlan(account.ai)
      let text = ''
      const { model, note } = await this.services.write(account.ai, {
        ...replyPrompt(this.services.settings(), { name: account.name, address: account.email }, message, wish.trim(), current.trim()),
        signal, onText: (more) => { text += more }, onRestart: () => { text = '' }
      })
      signal.throwIfAborted()
      if (!text.trim()) throw new Error('The model sent back no reply. Try again.')
      return { text: text.trim(), model, note, plan }
    } catch (error) {
      if (stopped.aborted) return null
      if (timeout.aborted) throw new Error("The model didn't finish within 10 minutes.")
      throw error
    }
  }

  stop(draftId: string): void {
    this.runs.get(draftId)?.controller.abort()
  }

  close(): void {
    for (const id of this.runs.keys()) this.stop(id)
  }
}
