import { ruleFolder, ruleFolders, SPECIAL_NAMES, toTarget } from '../shared/folders.ts'
import { type Account, type AiMethod, type Folder, type MessageDetail, type MessageSummary, type Rule, type RuleInput, type RuleList, type RuleReading, type RuleTrial, type Tag, type TagRule, type TrialChoice, type TrialProgress, MAX_TRIAL } from '../shared/types.ts'
import { Declined } from './ai.ts'
import type { Mail } from './mail.ts'
import { matchPrompt, readingPrompt } from './prompts.ts'
import type { Services } from './services.ts'
import type { Store } from './store.ts'

const FIRST_WAIT = 60_000
const LONGEST_WAIT = 30 * 60_000
/** After this long, a message that can't be checked is given up. */
const GIVE_UP = 3 * 24 * 3600_000
const TRIAL_AT_ONCE = 3
const MAX_TEXT = 1000

/** The model answered, but not in a way the app can use. */
class Unusable extends Error {}

/** The parts of a list such as "invoice, фактура". */
const parts = (list: string) => list.toLowerCase().split(',').map((p) => p.trim().replace(/\s+/g, ' ')).filter(Boolean)

/** Any of the names or addresses is enough. An empty list allows everyone. */
export function isFrom(list: string, { from }: Pick<MessageSummary, 'from'>): boolean {
  const wanted = parts(list)
  const sender = `${from.name} <${from.address}>`.toLowerCase()
  return wanted.length === 0 || wanted.some((w) => sender.includes(w))
}

/**
 * Finds a word also with another ending, as in "генератор" and "генератора", but not inside another: "art" isn't in "party".
 * In quotes, only the exact form counts.
 */
function patternOf(words: string): RegExp {
  const exact = /^["„“”](.+)["„“”]$/.exec(words)?.[1]
  const pattern = (exact ?? words).trim().split(' ')
    .map((w) => w.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&') + (exact === undefined && /\p{L}$/u.test(w) ? '\\p{L}*' : '')).join(' ')
  return new RegExp(`(?<![\\p{L}\\p{N}])${pattern}(?![\\p{L}\\p{N}])`, 'u')
}

/** Any of the words or phrases is enough. */
export function hasWords(list: string, { subject, text }: Pick<MessageDetail, 'subject' | 'text'>, where: 'any' | 'subject' | 'text' = 'any'): boolean {
  const wanted = parts(list)
  const all = (where === 'subject' ? subject : where === 'text' ? text : `${subject}\n${text}`).toLowerCase().replace(/\s+/g, ' ')
  return wanted.length === 0 || wanted.some((w) => patternOf(w).test(all))
}

type Words = Pick<RuleInput, 'words' | 'subjectWords' | 'textWords'>
const asksWords = (rule: Words) => !!(rule.words || rule.subjectWords || rule.textWords)
const wordsFit = (rule: Words, message: Pick<MessageDetail, 'subject' | 'text'>) =>
  hasWords(rule.words, message) && hasWords(rule.subjectWords, message, 'subject') && hasWords(rule.textWords, message, 'text')

/** The JSON object in an answer. Some models wrap it in words or a code block. */
function jsonIn(answer: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(answer.slice(answer.indexOf('{'), answer.lastIndexOf('}') + 1))
    return value && typeof value === 'object' ? value : null
  } catch {
    return null
  }
}

const line = (value: unknown, length = 200) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, length) : '')
const lines = (value: unknown) => (Array.isArray(value) ? value.map((v) => line(v)).filter(Boolean) : [])

/** Which of `count` conditions hold, by index, with the reason. Null when the answer makes no sense. */
export function readMatches(answer: string, count: number): Map<number, string> | null {
  const list = jsonIn(answer)?.matches
  if (!Array.isArray(list)) return null
  const found = new Map<number, string>()
  for (const m of list) {
    const number = Number(m?.condition)
    if (!Number.isInteger(number) || number < 1 || number > count) return null
    found.set(number - 1, line(m.reason))
  }
  return found
}

const marks = (rule: Pick<RuleInput, 'tags' | 'important' | 'read'>) => rule.tags.length > 0 || rule.important || rule.read

/** Carries out the person's rules on new inbox mail. The AI only says which conditions hold; the app acts. */
export class Rules {
  private store: Store
  private mail: Mail
  private services: Services
  private changed: () => void
  private running = new Map<number, Promise<void>>()
  /** Accounts whose rules can't run just now. */
  private waits = new Map<number, { until: number; delay: number; problem: string }>()
  /** What the AI said about messages that aren't done yet: by condition, the reason, or null when it isn't met. */
  private judged = new Map<number, Map<string, string | null>>()
  private closing = new AbortController()
  private trial: AbortController | null = null

  constructor(store: Store, mail: Mail, services: Services, changed: () => void) {
    this.store = store
    this.mail = mail
    this.services = services
    this.changed = changed
  }

  // The list of rules

  list(accountId: number): RuleList {
    return { rules: this.store.rules(accountId), events: this.store.ruleEvents(accountId) }
  }

  onTags(messageId: number): TagRule[] {
    return this.store.tagRules(messageId)
  }

  problems(): Record<number, string> {
    return Object.fromEntries([...this.waits].map(([id, w]) => [id, w.problem]))
  }

  private clean(rule: RuleInput): RuleInput {
    const known = new Set(this.store.tags().map((t) => t.id))
    const tidy = (list: string) => list.split(',').map((p) => p.trim()).filter(Boolean).join(', ')
    const next = { ...rule, text: rule.text.trim(), about: rule.about.trim(), from: tidy(rule.from), words: tidy(rule.words), subjectWords: tidy(rule.subjectWords), textWords: tidy(rule.textWords), tags: rule.tags.filter((id) => known.has(id)) }
    if (!next.about && !next.from && !asksWords(next)) throw new Error('Fill in at least one condition.')
    if ([next.text, next.about, next.from, next.words, next.subjectWords, next.textWords].some((t) => t.length > MAX_TEXT)) throw new Error(`Each text can have up to ${MAX_TEXT} characters.`)
    return next
  }

  save(accountId: number, rule: RuleInput): void {
    const next = this.clean(rule)
    if (!marks(next) && !next.move) throw new Error('Choose what to do with the message.')
    if (!this.store.account(accountId)) throw new Error('This account was removed.')
    this.store.saveRule(rule.shared ? null : accountId, next)
    this.changed()
  }

  remove(id: number): void {
    this.store.removeRule(id)
    this.changed()
  }

  order(ids: number[]): void {
    this.store.orderRules(ids)
    this.changed()
  }

  setAi(accountId: number, on: boolean): void {
    this.store.setAiRules(accountId, on)
    this.retry()
    this.changed()
  }

  /** Tries waiting accounts again soon, as something they depend on may have changed. */
  retry(): void {
    for (const wait of this.waits.values()) wait.until = 0
  }

  private method(account: Account | undefined): AiMethod {
    if (!account) throw new Error('This account was removed.')
    if (account.ai === 'off') throw new Error('AI is turned off for this account.')
    return account.ai
  }

  /** Turns a rule written in plain words into conditions and actions, for the person to check. */
  async read(accountId: number, text: string): Promise<RuleReading> {
    const method = this.method(this.store.account(accountId))
    if (!text.trim()) throw new Error('Write what the rule should do.')
    if (text.length > MAX_TEXT) throw new Error(`A rule can have up to ${MAX_TEXT} characters.`)
    const tags = this.store.tags()
    const folders = ruleFolders(accountId, this.store.folders())
    const nameOf = (f: Folder) => SPECIAL_NAMES[f.specialUse ?? ''] ?? f.path
    const { system, user } = readingPrompt(text.trim(), tags.map((t) => t.name), folders.slice(0, 200).map(nameOf))
    const found = await this.answer(method, system, user, this.closing.signal, (answer) => {
      const json = jsonIn(answer)
      return json && ('about' in json || 'from' in json || 'words' in json || 'subjectWords' in json || 'textWords' in json) ? json : null
    })
    const wanted = lines(found.tags)
    const tagNamed = (name: string) => tags.find((t) => t.name.toLowerCase() === name.toLowerCase())
    const place = line(found.move)
    const same = (name: string) => name.toLowerCase() === place.toLowerCase()
    const named = folders.filter((f) => same(f.name))
    const folder = place ? folders.find((f) => same(nameOf(f))) ?? (named.length === 1 ? named[0] : undefined) : undefined
    const notes = [line(found.problem, 300), place && !folder && `There is no folder “${place}” in this account.`, ...wanted.filter((n) => !tagNamed(n)).map((n) => `There is no tag “${n}” yet. You can add it under Tags.`)]
    return {
      about: line(found.about, MAX_TEXT), from: lines(found.from).join(', '), words: lines(found.words).join(', '),
      subjectWords: lines(found.subjectWords).join(', '), textWords: lines(found.textWords).join(', '),
      tags: [...new Set(wanted.flatMap((n) => tagNamed(n)?.id ?? []))], important: found.important === true, read: found.read === true,
      move: folder ? toTarget(folder) : null,
      note: notes.filter(Boolean).join(' ')
    }
  }

  /** Asks once more when the first answer can't be used. */
  private async answer<T>(method: AiMethod, system: string, user: string, signal: AbortSignal, read: (answer: string) => T | null): Promise<T> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = read(await this.services.ask(method, system, user, signal))
      if (result !== null) return result
    }
    throw new Unusable("The model's answer couldn't be read. Another model may do better.")
  }

  private matches(method: AiMethod, message: MessageDetail, conditions: string[], signal: AbortSignal): Promise<Map<number, string>> {
    const { system, user } = matchPrompt(conditions, message)
    return this.answer(method, system, user, signal, (answer) => readMatches(answer, conditions.length))
  }

  // Trying a rule

  private chosen(accountId: number, choice: TrialChoice): MessageSummary[] {
    if ('ids' in choice) {
      if (choice.ids.length === 0) throw new Error('Choose the messages to try the rule on.')
      if (choice.ids.length > MAX_TRIAL) throw new Error(`Choose up to ${MAX_TRIAL} messages.`)
      return choice.ids.map((id) => this.store.summaryOf(id)).filter((m) => m?.accountId === accountId).map((m) => m!).sort((a, b) => b.date - a.date)
    }
    const { first, last, from } = choice
    if (![first, last].every(Number.isInteger) || first < 1 || last < first) throw new Error('Choose a range of messages, such as 5 to 15.')
    if (last - first >= MAX_TRIAL) throw new Error(`A rule can be tried on up to ${MAX_TRIAL} messages at a time.`)
    const inbox = this.store.inbox(accountId)
    if (!inbox) throw new Error('The inbox of this account has not been loaded yet.')
    // To find a sender, all of them have to be looked at.
    const { messages } = this.store.messages({ view: inbox.id, search: '', limit: from.trim() ? 1_000_000 : last })
    return messages.filter((m) => isFrom(from, m)).slice(first - 1, last)
  }

  /** Which of the chosen messages the rule would match. Changes nothing. Resolves to null when stopped. */
  async try(accountId: number, input: RuleInput, choice: TrialChoice, onProgress: (progress: TrialProgress) => void = () => {}): Promise<RuleTrial[] | null> {
    const rule = this.clean(input)
    const account = this.store.account(accountId)
    const method = rule.about ? this.method(account) : null
    const messages = this.chosen(accountId, choice)
    this.stopTrial()
    const controller = this.trial = new AbortController()
    const signal = AbortSignal.any([controller.signal, this.closing.signal])
    const results: RuleTrial[] = []
    const test = async (m: MessageSummary): Promise<string | null> => {
      if (!isFrom(rule.from, m)) return null
      if (!asksWords(rule) && !method) return ''
      const message = await this.mail.message(m.id)
      signal.throwIfAborted()
      if (!wordsFit(rule, message)) return null
      return method ? (await this.matches(method, message, [rule.about], signal)).get(0) ?? null : ''
    }
    const rest = [...messages.entries()]
    let done = 0
    onProgress({ done, total: messages.length })
    const worker = async () => {
      for (let next = rest.shift(); next; next = rest.shift()) {
        const [i, m] = next
        const reason = await test(m)
        results[i] = { id: m.id, subject: m.subject, from: m.from, date: m.date, match: reason !== null, reason: reason ?? '' }
        if (!signal.aborted) onProgress({ done: ++done, total: messages.length })
      }
    }
    try {
      await Promise.all(Array.from({ length: TRIAL_AT_ONCE }, worker))
      return results
    } catch (error) {
      if (signal.aborted) return null
      // The other workers would go on sending mail.
      controller.abort()
      throw error
    }
  }

  stopTrial(): void {
    this.trial?.abort()
  }

  /** Carries a rule out on messages it was tried on, without saving it. Not stopped by closing the window. */
  async applyTo(accountId: number, input: RuleInput, matches: Pick<RuleTrial, 'id' | 'reason'>[], onProgress: (progress: TrialProgress) => void = () => {}): Promise<number[]> {
    const rule = this.clean(input)
    const folder = rule.move ? ruleFolder(rule.move, accountId, this.store.folders()) : undefined
    if (!marks(rule) && !folder) throw new Error('Choose what to do with the messages.')
    if (matches.length > MAX_TRIAL) throw new Error(`Choose up to ${MAX_TRIAL} messages.`)
    const events: number[] = []
    let done = 0
    try {
      for (const { id, reason } of matches) {
        this.closing.signal.throwIfAborted()
        onProgress({ done: done++, total: matches.length })
        const message = this.store.summaryOf(id)
        // It may have been moved or deleted since.
        if (message?.accountId !== accountId) continue
        const { event, changed } = await this.carryOut(rule, rule.id, message, reason)
        const moves = folder && message.folderId !== folder.id
        if (changed || moves) events.push(event)
        if (!moves) continue
        await this.mail.moveMessages([id], folder.id)
        this.store.setRuleMoved(event, toTarget(folder))
      }
    } catch (error) {
      throw new Error(`The rule stopped at message ${done} of ${matches.length}. The history shows what was done. ${(error as Error).message}`)
    } finally {
      this.changed()
    }
    return events
  }

  // New mail

  /** Checks mail that arrived since the last time. Meant to be called often; resolves when nothing is left to do now. */
  async work(now = Date.now()): Promise<void> {
    if (this.closing.signal.aborted) return
    for (const { accountId, fresh } of this.store.ruleQueues()) {
      if (this.running.has(accountId)) continue
      if (!fresh && now < (this.waits.get(accountId)?.until ?? 0)) continue
      this.running.set(accountId, this.workOn(accountId).finally(() => this.running.delete(accountId)))
    }
    await Promise.all(this.running.values())
  }

  private async workOn(accountId: number): Promise<void> {
    for (let next = this.store.nextForRules(accountId); next; next = this.store.nextForRules(accountId)) {
      try {
        await this.handle(accountId, next.id)
      } catch (error) {
        if (this.closing.signal.aborted) return
        const problem = (error as Error).message
        const lost = error instanceof Unusable || error instanceof Declined || Date.now() - next.queued > GIVE_UP
        if (!lost) {
          this.store.postponeRules(accountId, next.id)
          const delay = Math.min(LONGEST_WAIT, (this.waits.get(accountId)?.delay ?? FIRST_WAIT / 2) * 2)
          this.waits.set(accountId, { until: Date.now() + delay, delay, problem })
          return this.changed()
        }
        this.store.logRule(next.id, { ruleId: null, rule: '', reason: problem, tags: [], important: false, read: false })
      }
      this.store.doneWithRules(next.id)
      this.judged.delete(next.id)
      this.waits.delete(accountId)
      this.changed()
    }
  }

  private async handle(accountId: number, id: number): Promise<void> {
    const account = this.store.account(accountId)
    const summary = this.store.summaryOf(id)
    if (!account || !summary) return
    const ai = account.aiRules && account.ai !== 'off' ? account.ai : null
    // An earlier attempt may have got part of the way.
    const done = this.store.rulesAppliedTo(id)
    const folders = this.store.folders()
    const target = (r: Rule) => (r.move ? ruleFolder(r.move, accountId, folders) : undefined)
    const rules = this.store.rules(accountId).filter((r) => r.enabled && (marks(r) || target(r)) && !done.has(r.id) && (!r.about || ai) && isFrom(r.from, summary))
    const message = rules.some((r) => r.about || asksWords(r)) ? await this.mail.message(id) : null
    const left = message ? rules.filter((r) => wordsFit(r, message)) : rules
    for (const rule of left.filter((r) => !r.about)) await this.apply(rule.id, id, '')
    const asking = left.filter((r) => r.about)
    if (ai && message && asking.length > 0) {
      // Kept until the message is done, so what fails later doesn't ask the service again.
      const known = this.judged.get(id) ?? new Map<string, string | null>()
      this.judged.set(id, known)
      const open = [...new Set(asking.map((r) => r.about))].filter((about) => !known.has(about))
      if (open.length > 0) {
        const met = await this.matches(ai, message, open, this.closing.signal)
        open.forEach((about, i) => known.set(about, met.get(i) ?? null))
      }
      for (const rule of asking) {
        const reason = known.get(rule.about)
        if (typeof reason === 'string') await this.apply(rule.id, id, reason)
      }
    }

    // Moving comes last, as the message gets a new id by it. The first rule that wants to decides where to.
    const events = this.store.rulesAppliedTo(id)
    for (const rule of this.store.rules(accountId)) {
      const event = events.get(rule.id)
      const folder = target(rule)
      if (!rule.enabled || !event || !folder || !this.store.summaryOf(id)) continue
      await this.mail.moveMessages([id], folder.id)
      this.store.setRuleMoved(event, toTarget(folder))
      return
    }
  }

  private async apply(ruleId: number, messageId: number, reason: string): Promise<void> {
    // Either may have gone while the model was thinking.
    const rule = this.store.rule(ruleId)
    const message = this.store.summaryOf(messageId)
    if (rule?.enabled && message) await this.carryOut(rule, ruleId, message, reason)
  }

  /** Does what the rule says, except moving, and notes what that changed, so it can be undone. */
  private async carryOut(rule: RuleInput, ruleId: number | null, message: MessageSummary, reason: string): Promise<{ event: number; changed: boolean }> {
    const tags = this.store.tags().filter((t) => rule.tags.includes(t.id) && !message.keywords.includes(t.keyword))
    for (const tag of tags) await this.mail.setTag([message.id], tag.id, true)
    const important = rule.important && !message.flagged
    if (important) await this.mail.setFlag([message.id], 'flagged', true)
    const read = rule.read && !message.seen
    if (read) await this.mail.setFlag([message.id], 'seen', true)
    const event = this.store.logRule(message.id, { ruleId, rule: describe(rule), reason, tags: tags.map((t) => t.id), important, read })
    return { event, changed: tags.length > 0 || important || read }
  }

  async undo(eventId: number): Promise<void> {
    const event = this.store.ruleEvent(eventId)
    if (!event || event.undone) return
    const folder = event.moved && ruleFolder(event.moved, event.accountId, this.store.folders())
    const find = () => this.store.messageOfEvent(eventId, folder?.id)
    // A moved message is only known here again once its new folder was checked. The first check may have begun before the move.
    for (let i = 0; i < 2 && folder && find() === null; i++) await this.mail.sync(folder.id)
    const id = find()
    if (id === null) throw new Error('This message was deleted.')
    const known = new Set(this.store.tags().map((t: Tag) => t.id))
    for (const tag of event.tags.filter((t) => known.has(t))) await this.mail.setTag([id], tag, false)
    if (event.important) await this.mail.setFlag([id], 'flagged', false)
    if (event.read) await this.mail.setFlag([id], 'seen', false)
    const inbox = this.store.inbox(event.accountId)
    // The person may have moved it on since.
    if (folder && inbox && this.store.summaryOf(id)?.folderId === folder.id) await this.mail.moveMessages([id], inbox.id)
    this.store.setRuleUndone(eventId)
    this.changed()
  }

  close(): void {
    this.closing.abort()
  }
}

/** The conditions of a rule in one line, for the history. */
export const describe = ({ about, from, words, subjectWords, textWords }: Pick<Rule, 'about' | 'from' | 'words' | 'subjectWords' | 'textWords'>) =>
  [about, from && `From ${from}`, words && `Contains ${words}`, subjectWords && `Subject contains ${subjectWords}`, textWords && `Text contains ${textWords}`]
   .filter(Boolean).join('; ')
