import { type FormEvent, useCallback, useEffect, useState } from 'react'
import { ruleFolder, ruleFolders, targetName, toTarget } from '../../shared/folders.ts'
import { type Account, type Folder, type Rule, type RuleEvent, type RuleInput, type RuleList, type RuleTrial, type Tag, type TrialProgress, MAX_TRIAL } from '../../shared/types.ts'
import { METHOD_NAMES } from './AiSettings.tsx'
import { folderName, isSpecial, shortDate } from './format.ts'
import { Icon } from './Icon.tsx'
import { useReorder } from './reorder.ts'
import { TagChips } from './Tags.tsx'
import { countOf, LATEST, toChoice, TrialPicker } from './TrialPicker.tsx'

const EMPTY: RuleInput = { id: null, shared: false, enabled: true, text: '', about: '', from: '', words: '', subjectWords: '', textWords: '', tags: [], important: false, read: false, move: null }

interface Props {
  accounts: Account[]
  folders: Folder[]
  tags: Tag[]
  problems: Record<number, string>
  current: number | null
  onClose(): void
}

/** What the app does by itself with new mail: the rules, and what they did. */
export function Rules({ accounts, folders, tags, problems, current, onClose }: Props) {
  const [accountId, setAccountId] = useState(current ?? accounts[0]!.id)
  const [list, setList] = useState<RuleList | null>(null)
  const [editing, setEditing] = useState<RuleInput | null>(null)
  const [error, setError] = useState<string | null>(null)
  const account = accounts.find((a) => a.id === accountId) ?? accounts[0]!

  const load = useCallback(() => {
    let wanted = true
    void window.mail.rules(accountId).then((loaded) => { if (wanted) setList(loaded) })
    return () => { wanted = false }
  }, [accountId])
  useEffect(load, [load])
  useEffect(() => window.mail.onChange(load), [load])

  const attempt = async (work: () => Promise<void>) => {
    setError(null)
    try {
      await work()
    } catch (e) {
      setError((e as Error).message)
    }
    load()
  }

  const reorder = useReorder(list?.rules.map((r) => r.id) ?? [], (ids) => void attempt(async () => {
    setList((l) => l && { ...l, rules: ids.map((id) => l.rules.find((r) => r.id === id)!) })
    await window.mail.orderRules(ids)
  }), (id) => `[data-rule="${id}"] .rule-grip`)

  if (editing) return <RuleForm account={account} inbox={folders.find((f) => f.accountId === account.id && f.specialUse === '\\Inbox')?.id} folders={folders} tags={tags} start={editing} onClose={() => { setEditing(null); load() }} />

  const needAi = list?.rules.some((r) => r.enabled && r.about) ?? false
  const service = METHOD_NAMES[account.ai]
  return (
    <div className="account-form wide rules">
      <h2>Rules</h2>
      <p className="step-note">Rules act on new mail in the inbox as it arrives, while the app is running. Use the globe to make a rule count for all accounts.</p>
      <select aria-label="Account" value={account.id} onChange={(e) => { setList(null); setError(null); setAccountId(Number(e.target.value)) }}>
        {accounts.map((a) => <option key={a.id} value={a.id}>{a.name === a.email ? a.email : `${a.name} <${a.email}>`}</option>)}
      </select>

      {account.ai === 'off'
        ? <p className="step-note">AI is off for this account, so only rules on senders and exact words work here. You can turn it on in this account's settings.</p>
        : (
          <label className="check rules-ai">
            <input type="checkbox" checked={account.aiRules} onChange={(e) => attempt(() => window.mail.setAiRules(account.id, e.target.checked))} />
            <span>Let AI read new mail in this account
              <small>The text, subject, sender and date of new inbox mail then go to {service}, but only when a rule needs it.</small>
            </span>
          </label>
        )}
      {needAi && !account.aiRules && account.ai !== 'off' && <p className="form-warning">Rules marked AI don't work in this account until you turn this on.</p>}
      {problems[account.id] && <p className="form-error">Rules are waiting: {problems[account.id]}</p>}

      {list && list.rules.length > 1 && (
        <p className="step-note rule-order">
          <strong>The order matters when several rules move the same message:</strong> the one nearest the top decides where it goes.
          Tags and marks are added by every rule that matches. Drag a rule by its number to change the order.
        </p>
      )}
      <ol className="rule-rows" aria-label="Rules">
        {list?.rules.map((r, i) => (
          <li key={r.id} data-rule={r.id} {...reorder.item(r.id)} className={`${r.enabled ? '' : 'rule-off'}${reorder.dropClass(r.id)}`}>
            {list.rules.length > 1 && (
              <button className="rule-grip" aria-label={`Rule ${i + 1} of ${list.rules.length}. Move with Alt+Up or Alt+Down`} title="Drag to reorder, or press Alt+Up or Alt+Down"
                {...reorder.drag(r.id)} onKeyDown={reorder.onKeyDown(r.id)}><Icon name="grip" />{i + 1}</button>
            )}
            <input type="checkbox" aria-label={`Use the rule: ${conditions(r).join(', ')}`} title={r.enabled ? 'On' : 'Off'} checked={r.enabled}
              onChange={(e) => attempt(() => window.mail.saveRule(account.id, { ...r, enabled: e.target.checked }))} />
            <div className="rule-text">
              {conditions(r).map((c, i) => <p key={i}>{i > 0 && 'and '}{c}{c === r.about && <span className="ai-mark" title="Judged by AI">AI</span>}</p>)}
              <Effects rule={r} tags={tags} />
              {r.move && !ruleFolder(r.move, account.id, folders) && <small>This account has no folder “{targetName(r.move)}”, so mail stays in the inbox.</small>}
            </div>
            <button className="icon-button" aria-label="Use in all accounts" aria-pressed={r.shared}
              title={r.shared ? 'In all accounts. Click to keep it in this account only.' : 'Use in all accounts'}
              onClick={() => attempt(() => window.mail.saveRule(account.id, { ...r, shared: !r.shared }))}><Icon name="globe" /></button>
            <button className="icon-button" aria-label="Edit rule" title="Edit" onClick={() => setEditing(r)}><Icon name="pencil" /></button>
            <button className="icon-button" aria-label="Remove rule" title={r.shared ? 'Remove from all accounts' : 'Remove'} onClick={() => attempt(() => window.mail.removeRule(r.id))}><Icon name="trash" /></button>
          </li>
        ))}
      </ol>
      {list?.rules.length === 0 && <p className="step-note">No rules yet. Add one to have new mail tagged or moved for you.</p>}

      {list && list.events.length > 0 && <>
        <h3>History</h3>
        <ul className="rule-events" aria-label="History">
          {list.events.map((e) => <EventRow key={e.id} event={e} tags={tags} onUndo={() => attempt(() => window.mail.undoRule(e.id))} />)}
        </ul>
      </>}
      {error && <p className="form-error" role="alert">{error}</p>}
      <footer>
        <button type="button" className="primary" onClick={() => setEditing(EMPTY)}>Add rule</button>
        <span role="status" />
        <button type="button" onClick={onClose}>Close</button>
      </footer>
    </div>
  )
}

const CONDITIONS = ['about', 'from', 'words', 'subjectWords', 'textWords']
const anyOf = (list: string) => list.split(', ').join(' or ')
const conditions = (r: Pick<Rule, 'about' | 'from' | 'words' | 'subjectWords' | 'textWords'>): string[] =>
  [r.about, r.from && `From ${anyOf(r.from)}`, r.words && `Contains ${anyOf(r.words)}`,
    r.subjectWords && `Subject contains ${anyOf(r.subjectWords)}`, r.textWords && `Text contains ${anyOf(r.textWords)}`].filter(Boolean)

/** What a rule does, or did. */
function Effects({ rule, tags }: { rule: Pick<RuleInput, 'tags' | 'important' | 'read' | 'move'>; tags: Tag[] }) {
  const put = tags.filter((t) => rule.tags.includes(t.id))
  return (
    <div className="rule-effects">
      <TagChips tags={put} />
      {rule.important && <span className="rule-star"><Icon name="star" />Important</span>}
      {rule.read && <span>Marked as read</span>}
      {rule.move && <span className="rule-star"><Icon name={rule.move.special === '\\Trash' ? 'trash' : 'folder'} />Moved to {targetName(rule.move)}</span>}
      {put.length === 0 && !rule.important && !rule.read && !rule.move && <span>Does nothing</span>}
    </div>
  )
}

function EventRow({ event: e, tags, onUndo }: { event: RuleEvent; tags: Tag[]; onUndo(): void }) {
  const changed = tags.some((t) => e.tags.includes(t.id)) || e.important || e.read || e.moved
  return (
    <li className={e.undone ? 'rule-off' : undefined}>
      <div className="rule-text">
        <p><strong>{e.subject || '(No subject)'}</strong> from {e.from.name || e.from.address}, {shortDate(e.date)}</p>
        {e.rule
          ? <><p>{e.rule}</p>{e.reason && <small>{e.reason}</small>}{changed ? <Effects rule={{ ...e, move: e.moved }} tags={tags} /> : <small>Nothing had to change.</small>}</>
          : <small>The rules couldn't finish: {e.reason}</small>}
      </div>
      {e.undone ? <small>Undone</small> : changed && <button className="link" onClick={onUndo}>Undo</button>}
    </li>
  )
}

function RuleForm({ account, inbox, folders, tags, start, onClose }: { account: Account; inbox: number | undefined; folders: Folder[]; tags: Tag[]; start: RuleInput; onClose(): void }) {
  const [rule, setRule] = useState(start)
  // A new rule starts with the person's own words, unless nothing can read them.
  const [open, setOpen] = useState(start.id !== null || account.ai === 'off')
  const [note, setNote] = useState('')
  /** The words that the conditions and actions were made from. */
  const [readText, setReadText] = useState(start.text)
  const [busy, setBusy] = useState<'reading' | 'trying' | 'applying' | 'undoing' | null>(null)
  const [trials, setTrials] = useState<RuleTrial[] | null>(null)
  /** What carrying the rule out on the matching messages changed. */
  const [applied, setApplied] = useState<number[] | null>(null)
  const [picked, setPicked] = useState(LATEST)
  const [advanced, setAdvanced] = useState(false)
  const [progress, setProgress] = useState<TrialProgress | null>(null)
  const [error, setError] = useState<string | null>(null)
  const service = METHOD_NAMES[account.ai]

  useEffect(() => () => void window.mail.stopTrial(), [])
  useEffect(() => window.mail.onTrial(setProgress), [])

  const forget = () => {
    setTrials(null)
    setApplied(null)
  }
  const set = (part: Partial<RuleInput>) => {
    setRule((r) => ({ ...r, ...part }))
    // Another action doesn't change which messages match. Once carried out, they may be elsewhere.
    if (applied || CONDITIONS.some((c) => c in part)) forget()
  }
  const run = async (kind: typeof busy, work: () => Promise<void>) => {
    setBusy(kind)
    setError(null)
    try {
      await work()
    } catch (e) {
      setError((e as Error).message)
    }
    setBusy(null)
  }
  const read = () => run('reading', async () => {
    const { note, ...found } = await window.mail.readRule(account.id, rule.text)
    set(found)
    setNote(note)
    setReadText(rule.text)
    setOpen(true)
  })
  const test = () => run('trying', async () => {
    forget()
    setProgress(null)
    setTrials(await window.mail.tryRule(account.id, rule, toChoice(picked)))
  })
  const apply = () => run('applying', async () => {
    setProgress(null)
    setApplied(await window.mail.applyRule(account.id, rule, matched.map(({ id, reason }) => ({ id, reason }))))
  })
  const undo = () => run('undoing', async () => {
    const events = applied!
    // Messages that move back are new ones to the app.
    forget()
    for (const id of events) await window.mail.undoRule(id)
  })
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (!open) return void read()
    void run(null, async () => {
      await window.mail.saveRule(account.id, rule)
      onClose()
    })
  }
  const count = countOf(picked)
  const targets = ruleFolders(account.id, folders)
  const chosen = rule.move && ruleFolder(rule.move, account.id, folders)
  const acts = rule.tags.length > 0 || rule.important || rule.read || !!chosen
  const matched = trials?.filter((t) => t.match) ?? []

  return (
    <form className="account-form wide rules" onSubmit={submit}>
      <h2>{start.id === null ? 'New rule' : 'Edit rule'}</h2>
      {account.ai !== 'off' && (
        <div className="rule-words">
          <label>The rule in your own words
            <textarea rows={2} autoFocus={!open} maxLength={1000} value={rule.text} disabled={busy === 'reading'}
              placeholder="If a message talks about the test generator, tag it with Urgent" onChange={(e) => setRule({ ...rule, text: e.target.value })} />
          </label>
          {(!open || busy === 'reading' || (rule.text.trim() !== '' && rule.text.trim() !== readText.trim())) && <div>
            <button type="button" className={open ? undefined : 'primary'} disabled={!!busy || !rule.text.trim()} onClick={read}>{busy === 'reading' ? 'Reading…' : open ? 'Update the rule below' : 'Fill in the rule'}</button>
            {!open && <button type="button" className="link" disabled={!!busy} onClick={() => setOpen(true)}>Fill it in myself</button>}
            <small>
              {open ? `You changed the text. ${service} can read it again and replace the conditions and actions below.`
                : `${service} turns your text into conditions and actions, which you can check before saving.`}
              {' '}It also gets the names of your tags and folders, but none of your emails.
            </small>
          </div>}
        </div>
      )}
      {open && <>
        {note && <p className="form-warning">{note}</p>}
        <h3>When all of this is true</h3>
        <fieldset>
          <label className="rule-about">AI finds that
            <input value={rule.about} placeholder="The email is about…" onChange={(e) => set({ about: e.target.value })} />
          </label>
          <label>It is from
            <input value={rule.from} spellCheck={false} placeholder="Anyone" onChange={(e) => set({ from: e.target.value })} />
            <small>Names, addresses or parts of them.</small>
          </label>
          <label>Subject or text contains
            <input value={rule.words} placeholder="Any words" onChange={(e) => set({ words: e.target.value })} />
          </label>
          <label>Subject contains
            <input value={rule.subjectWords} placeholder="Any words" onChange={(e) => set({ subjectWords: e.target.value })} />
          </label>
          <label>Text contains
            <input value={rule.textWords} placeholder="Any words" onChange={(e) => set({ textWords: e.target.value })} />
          </label>
          <small className="rule-about">Other endings count too: “генератор” also finds “генератора”. For one exact form, put it in quotes. Separate several with commas; one of them is enough.</small>
        </fieldset>
        <h3>Do this</h3>
        <div className="rule-actions">
          {tags.map((t) => (
            <label key={t.id} className="check">
              <input type="checkbox" checked={rule.tags.includes(t.id)} onChange={(e) => set({ tags: e.target.checked ? [...rule.tags, t.id] : rule.tags.filter((id) => id !== t.id) })} />
              <TagChips tags={[t]} />
            </label>
          ))}
          <label className="check"><input type="checkbox" checked={rule.important} onChange={(e) => set({ important: e.target.checked })} /><span>Mark as important</span></label>
          <label className="check"><input type="checkbox" checked={rule.read} onChange={(e) => set({ read: e.target.checked })} /><span>Mark as read</span></label>
        </div>
        {(targets.length > 0 || rule.move) ? (
          <label className="rule-move">Move it to
            <select value={rule.move ? chosen?.id ?? 'other' : ''} onChange={(e) => {
              const folder = targets.find((f) => f.id === Number(e.target.value))
              if (e.target.value !== 'other') set({ move: folder ? toTarget(folder) : null })
            }}>
              <option value="">Leave it in the inbox</option>
              {rule.move && !chosen && <option value="other">{targetName(rule.move)} (not in this account)</option>}
              {targets.map((f) => <option key={f.id} value={f.id}>{'\u00a0'.repeat(isSpecial(f) ? 0 : f.depth * 3)}{folderName(f)}</option>)}
            </select>
            {rule.move && <small>
              If several rules move the same message, the one nearest the top of the list decides.
              {rule.shared && ' In accounts without this folder, the message stays in the inbox.'}
              {rule.move.special === '\\Trash' && ' Many mail servers empty Trash after a while.'}
            </small>}
          </label>
        ) : <p className="step-note rule-move">This account has no other folders to move mail to.</p>}
        <label className="check rule-shared"><input type="checkbox" checked={rule.shared} onChange={(e) => set({ shared: e.target.checked })} /><span>Use this rule in all accounts</span></label>

        <h3>Try it first</h3>
        {advanced && <div onKeyDown={(e) => {
          // Enter would save the rule.
          if (e.key !== 'Enter' || !(e.target instanceof HTMLInputElement)) return
          e.preventDefault()
          if (!busy && count > 0 && e.target.type === 'number') void test()
        }}>
          <TrialPicker inbox={inbox} picked={picked} disabled={!!busy} onPick={(next) => { setPicked(next); forget() }} />
        </div>}
        <div className="rule-try">
          {busy === 'trying'
            ? <button type="button" onClick={() => void window.mail.stopTrial()}>Stop</button>
            : <button type="button" disabled={!!busy || count === 0 || count > MAX_TRIAL} onClick={test}>{!advanced ? `Try it on the last ${count} messages` : count === 0 ? 'Try it' : count === 1 ? 'Try it on 1 message' : `Try it on ${count} messages`}</button>}
          <button type="button" className="link" aria-expanded={advanced} disabled={!!busy} onClick={() => {
            // Hidden choices must not count.
            if (advanced) { setPicked(LATEST); forget() }
            setAdvanced(!advanced)
          }}>{advanced ? 'Hide advanced options' : 'Advanced options'}</button>
          <small role="status">
            {busy === 'trying' ? (progress ? `Checked ${progress.done} of ${progress.total}…` : 'Checking…')
              : trials ? (trials.length === 0 ? 'No downloaded message fits this choice.' : `${matched.length} of ${trials.length} match.${applied ? '' : ' Nothing was changed.'}`)
                : `Nothing is changed.${rule.about ? ` Their text goes to ${service}.` : ''}`}
          </small>
        </div>
        {trials && trials.length > 0 && (
          <ul className="rule-events" aria-label="Result of the trial">
            {trials.map((t) => (
              <li key={t.id} className={t.match ? undefined : 'rule-off'}>
                <Icon name={t.match ? 'check' : 'close'} />
                <div className="rule-text">
                  <p>{!t.match && <span className="visually-hidden">No match: </span>}<strong>{t.subject || '(No subject)'}</strong> from {t.from.name || t.from.address}</p>
                  {t.reason && <small>{t.reason}</small>}
                </div>
              </li>
            ))}
          </ul>
        )}
        {matched.length > 0 && (
          <div className="rule-try">
            {applied
              ? applied.length > 0 && <button type="button" disabled={!!busy} onClick={undo}>Undo</button>
              : <button type="button" disabled={!!busy || !acts} onClick={apply}>{matched.length === 1 ? 'Apply to the matching message' : `Apply to the ${matched.length} matching messages`}</button>}
            <small role="status">
              {busy === 'applying' ? (progress ? `Working on ${progress.done + 1} of ${progress.total}…` : 'Working…')
                : applied ? `${applied.length === 0 ? 'Nothing had to change.' : `Done. ${applied.length === 1 ? '1 message was' : `${applied.length} messages were`} changed.`}${start.id === null ? ' Save the rule to use it on new mail too.' : ''}`
                  : acts ? 'Does the above with them now. You can undo it.' : 'Choose what to do above first.'}
            </small>
          </div>
        )}
        {busy === 'undoing' && <p className="step-note" role="status">Undoing…</p>}
      </>}
      {error && <p className="form-error" role="alert">{error}</p>}
      <footer className="end">
        <button type="button" onClick={onClose}>Cancel</button>
        {open && <button type="submit" className="primary" disabled={!!busy}>Save rule</button>}
      </footer>
    </form>
  )
}
