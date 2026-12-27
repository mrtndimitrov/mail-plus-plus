import type { MessageDetail, Summary, SummaryProgress } from '../shared/types.ts'
import { prompts, stampOf } from './prompts.ts'
import type { Services } from './services.ts'
import type { Store } from './store.ts'

const RUN_TIMEOUT = 10 * 60_000
/** More than any of the models reads at once. */
const MAX_TEXT = 1_500_000

interface Run extends SummaryProgress {
  controller: AbortController
  done: Promise<Summary | null>
}

/** Writes and keeps summaries of messages, with the service chosen for their account. */
export class Summaries {
  private runs = new Map<number, Run>()
  private store: Store
  private services: Services
  private message: (id: number) => Promise<MessageDetail>
  private onProgress: (progress: SummaryProgress) => void

  constructor(store: Store, services: Services, message: (id: number) => Promise<MessageDetail>, onProgress: (progress: SummaryProgress) => void) {
    this.store = store
    this.services = services
    this.message = message
    this.onProgress = onProgress
  }

  private plan(message: MessageDetail) {
    const method = this.store.account(message.accountId)?.ai ?? 'off'
    if (method === 'off') return null
    const settings = this.services.settings()
    const prompt = prompts(settings, message)
    // Changing the model for rules doesn't make a summary outdated.
    const conf = JSON.stringify(settings[method], (key, value) => (/rulesModel/i.test(key) ? undefined : value))
    return { method, ...prompt, stamp: stampOf(method, conf, prompt.system, prompt.user) }
  }

  /** The summary kept for a message, and what has been written of a new one. */
  async kept(id: number): Promise<{ summary: Summary | null; progress: SummaryProgress | null }> {
    const run = this.runs.get(id)
    const progress = run ? { messageId: id, text: run.text, plan: run.plan } : null
    const kept = this.store.summary(id)
    if (!kept) return { summary: null, progress }
    const plan = this.plan(await this.message(id))
    const { stamp, ...summary } = kept
    return { summary: { ...summary, outdated: plan !== null && plan.stamp !== stamp }, progress }
  }

  /** Resolves to null when stopped. Asking again while one is being written waits for that one. */
  summarize(id: number): Promise<Summary | null> {
    const existing = this.runs.get(id)
    if (existing) return existing.done
    const run: Run = { messageId: id, text: '', plan: false, controller: new AbortController(), done: Promise.resolve(null) }
    this.runs.set(id, run)
    run.done = this.write(run).finally(() => this.runs.delete(id))
    return run.done
  }

  private async write(run: Run): Promise<Summary | null> {
    const id = run.messageId
    const timeout = AbortSignal.timeout(RUN_TIMEOUT)
    const signal = AbortSignal.any([run.controller.signal, timeout])
    const show = (text: string) => {
      if (signal.aborted) return
      run.text = text
      this.onProgress({ messageId: id, text, plan: run.plan })
    }
    try {
      const message = await this.message(id)
      const plan = this.plan(message)
      if (!plan) throw new Error('AI is turned off for this account.')
      if (!message.text.trim()) throw new Error('This message has no text to summarize.')
      if (message.text.length > MAX_TEXT) throw new Error('This message is too long to summarize.')
      run.plan = this.services.usesPlan(plan.method)
      show('')
      const { model, note } = await this.services.write(plan.method, {
        system: plan.system, user: plan.user, signal, onText: (text) => show(run.text + text), onRestart: () => show('')
      })
      signal.throwIfAborted()
      const text = run.text.trim()
      if (!text) throw new Error('The model sent back no summary. Try again.')
      const summary = { text, model, note, plan: run.plan, date: Date.now() }
      this.store.saveSummary(id, { ...summary, stamp: plan.stamp })
      return { ...summary, outdated: false }
    } catch (error) {
      if (run.controller.signal.aborted) return null
      if (timeout.aborted) throw new Error("The model didn't finish within 10 minutes.")
      throw error
    }
  }

  stop(id: number): void {
    this.runs.get(id)?.controller.abort()
  }

  close(): void {
    for (const id of this.runs.keys()) this.stop(id)
  }
}
