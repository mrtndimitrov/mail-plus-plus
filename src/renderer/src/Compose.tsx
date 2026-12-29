import { type ClipboardEvent, type DragEvent, type FormEvent, useEffect, useRef, useState } from 'react'
import { addressLine, type ComposeKind, composeSubject, parseMailto, replyRecipients } from '../../shared/compose.ts'
import type { Account, AiReply, Contact, Draft, MailState, MessageDetail, OutgoingMessage, ReplySource } from '../../shared/types.ts'
import { displayName, fileSize, fullAddress, fullDate } from './format.ts'
import { CHATGPT_USAGE } from './Summary.tsx'
import { Icon, type IconName } from './Icon.tsx'
import { Modal } from './Modal.tsx'
import { RecipientField } from './RecipientField.tsx'
import { escapeHtml, linesToHtml, quotable, textToHtml } from './sanitize.ts'

const EXTRA = ['Cc', 'Bcc', 'Reply-To'] as const
type Extra = (typeof EXTRA)[number]
type Attached = { key: string; size: number; file: OutgoingMessage['attachments'][number] }

const query = new URLSearchParams(location.search)
const draftId = query.get('draft')!
/** Opened with "AI reply". */
const withAi = query.get('ai') !== null
/** Often enough that little is lost when the app stops. */
const KEEP_EVERY = 2000

/** The page of a window that writes one message. */
export function ComposeWindow() {
  const kind = query.get('compose') as ComposeKind
  const messageId = query.get('message')
  const [loaded, setLoaded] = useState<{ state: MailState; source: ReplySource | null; draft: Draft | null } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    setError(null)
    const id = messageId === null ? null : Number(messageId)
    Promise.all([
      window.mail.state(),
      id !== null && kind !== 'draft' ? window.mail.replySource(id) : null,
      kind === 'draft' ? window.mail.loadDraft(draftId, id) : null
    ]).then(
      ([state, source, draft]) => setLoaded({ state, source, draft }), (e: Error) => setError(e.message))
  }, [kind, messageId, attempt])

  if (error) {
    return <div className="reader-note" role="alert"><p>{error}</p><button onClick={() => setAttempt(attempt + 1)}>Try again</button></div>
  }
  if (!loaded) return <p className="reader-note" role="status">Loading message…</p>
  if (loaded.state.accounts.length === 0) return <p className="reader-note">Add an account in the main window first.</p>
  return <Composer kind={kind} state={loaded.state} source={loaded.source} draft={loaded.draft} />
}

/** Whether everything written is selected. */
function allSelected(editor: HTMLElement): boolean {
  const selection = getSelection()
  if (!selection?.rangeCount || selection.isCollapsed || !editor.contains(selection.anchorNode) || !editor.contains(selection.focusNode)) return false
  const range = selection.getRangeAt(0)
  const [before, after] = [document.createRange(), document.createRange()]
  before.selectNodeContents(editor)
  before.setEnd(range.startContainer, range.startOffset)
  after.selectNodeContents(editor)
  after.setStart(range.endContainer, range.endOffset)
  return [before, after].every((r) => !r.toString().trim() && !r.cloneContents().querySelector('img'))
}

/** The original below an answer, or in full when forwarding. */
function quote(message: MessageDetail, kind: ComposeKind, images: boolean): string {
  const content = quotable(message.html ?? textToHtml(message.text), images)
  if (kind !== 'forward') {
    return `<div>On ${escapeHtml(fullDate(message.date))}, ${escapeHtml(displayName(message.from))} wrote:</div>
      <blockquote style="margin:8px 0 0;padding-left:12px;border-left:2px solid #b9c3d8">${content}</blockquote>`
  }
  const people = (list: MessageDetail['to']) => list.map(fullAddress).join(', ')
  const lines = [['From', fullAddress(message.from)], ['Date', fullDate(message.date)], ['Subject', message.subject], ['To', people(message.to)], ['Cc', people(message.cc)]]
  return `<div>---------- Forwarded message ----------<br>${lines.filter(([, value]) => value).map(([name, value]) => `${name}: ${escapeHtml(value!)}`).join('<br>')}</div><br>${content}`
}

/** What the window starts with. */
function start(kind: ComposeKind, state: MailState, source: ReplySource | null, draft: Draft | null) {
  if (draft) {
    const { message } = draft
    return {
      ...message, html: quotable(message.html || textToHtml(message.text), true),
      attachments: message.attachments.map((file): Attached => ({ key: crypto.randomUUID(), size: 'content' in file ? file.content.length : file.size, file }))
    }
  }
  const none = { bcc: '', replyTo: '', inReplyTo: null, references: [] }
  const mailto = parseMailto(query.get('mailto') ?? '')
  const accountId = source?.message.accountId ?? (state.accounts.find((a) => a.id === Number(query.get('account'))) ?? state.accounts[0]!).id
  if (!source) {
    return { ...none, accountId, to: query.get('to') ?? mailto.to, cc: '', subject: mailto.subject, html: mailto.text ? textToHtml(mailto.text) : '<div><br></div>', attachments: [] as Attached[] }
  }
  const { message, replyTo } = source
  const account = state.accounts.find((a) => a.id === accountId)!
  const junk = state.folders.find((f) => f.id === message.folderId)?.specialUse === '\\Junk'
  const { to, cc } = kind === 'forward' ? { to: [], cc: [] } : replyRecipients(message, replyTo, account.email, kind === 'replyAll')
  return {
    ...none, ...(kind !== 'forward' && { inReplyTo: source.messageId, references: [...source.references, ...(source.messageId ? [source.messageId] : [])] }),
    accountId, to: addressLine(to), cc: addressLine(cc), subject: composeSubject(message.subject, kind),
    // The first block holds the answer. An AI reply replaces what is in it.
    html: `${withAi ? '<div><div><br></div></div>' : '<div><br></div>'}<div><br></div>${quote(message, kind, junk ? account.showImagesInJunk : account.showImages)}`,
    attachments: kind !== 'forward' ? [] : message.attachments.map((a): Attached =>
      ({ key: `original-${a.index}`, size: a.size, file: { messageId: message.id, index: a.index, filename: a.filename, size: a.size } }))
  }
}

function Composer({ kind, state, source, draft }: { kind: ComposeKind; state: MailState; source: ReplySource | null; draft: Draft | null }) {
  const [initial] = useState(() => start(kind, state, source, draft))
  const [accountId, setAccountId] = useState(initial.accountId)
  const [to, setTo] = useState(initial.to)
  /** The optional fields that are shown, with what they hold. */
  const [extra, setExtra] = useState<Partial<Record<Extra, string>>>({
    ...(initial.cc && { Cc: initial.cc }), ...(initial.bcc && { Bcc: initial.bcc }), ...(initial.replyTo && { 'Reply-To': initial.replyTo })
  })
  const [added, setAdded] = useState<Extra | null>(null)
  const [contacts, setContacts] = useState<Contact[]>([])
  const [subject, setSubject] = useState(initial.subject)
  const [attachments, setAttachments] = useState(initial.attachments)
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** What went wrong after the message was sent. */
  const [problems, setProblems] = useState<string[] | null>(null)
  const editor = useRef<HTMLDivElement>(null)
  const files = useRef<HTMLInputElement>(null)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState<string | null>(null)
  /** Asks what to do with an unsent message before closing. */
  const [asking, setAsking] = useState(false)
  /** Holds something that was neither sent nor saved as a draft. */
  const dirty = useRef(false)
  /** Holds something the copy on this computer doesn't have yet. */
  const unkept = useRef(false)
  /** The attachments that copy has, as they are too big to store every time. */
  const keptFiles = useRef<Attached[] | null>(null)
  const replaces = useRef(draft?.replaces ?? null)
  /** The draft on this computer that discarding later changes goes back to. */
  const fallback = useRef(draft && query.get('message') === null ? draft.message : null)
  const queue = useRef<Promise<unknown>>(Promise.resolve())
  const account = state.accounts.find((a) => a.id === accountId)!
  const answer = useRef<HTMLElement | null>(null)
  const [writing, setWriting] = useState(false)

  const touch = () => {
    dirty.current = unkept.current = true
    setSaved(null)
  }
  /** Runs one thing at a time, so that an older version never replaces a newer one. */
  const inTurn = <T,>(work: () => Promise<T>): Promise<T> => {
    const result = queue.current.then(work)
    queue.current = result.catch(() => {})
    return result
  }
  const latest = useRef<() => { message: OutgoingMessage; files: Attached[] }>(null!)
  latest.current = () => ({
    message: {
      accountId, to, cc: extra.Cc ?? '', bcc: extra.Bcc ?? '', replyTo: extra['Reply-To'] ?? '', subject: subject.trim(),
      html: `<!DOCTYPE html><html><body>${editor.current!.innerHTML}</body></html>`, text: editor.current!.innerText,
      attachments: attachments.map((a) => a.file), inReplyTo: initial.inReplyTo, references: initial.references
    },
    files: attachments
  })

  useEffect(() => {
    const timer = setInterval(() => {
      if (!unkept.current) return
      void inTurn(async () => {
        if (!unkept.current || !editor.current) return
        unkept.current = false
        const { message, files } = latest.current()
        const changed = files !== keptFiles.current
        try {
          await window.mail.keepDraft({ id: draftId, replaces: replaces.current, message: changed ? message : { ...message, attachments: [] } }, changed)
          keptFiles.current = files
        } catch {
          // Tried again with the next round.
          unkept.current = true
        }
      })
    }, KEEP_EVERY)
    return () => clearInterval(timer)
  }, [])

  const saveDraft = async (): Promise<boolean> => {
    if (sending || saving) return false
    setSaving(true)
    setError(null)
    const done = await inTurn(async () => {
      dirty.current = unkept.current = false
      const { message, files } = latest.current()
      try {
        const result = await window.mail.saveDraft({ id: draftId, replaces: replaces.current, message })
        replaces.current = result.replaces
        keptFiles.current = result.local ? files : null
        fallback.current = result.local ? message : null
        // Unless something was typed in the meantime.
        if (!dirty.current) setSaved(!result.local ? 'Saved in Drafts' : result.problem ? `Saved on this computer only. ${result.problem}` : 'Saved on this computer')
        return true
      } catch (e) {
        dirty.current = unkept.current = true
        setError((e as Error).message)
        return false
      }
    })
    setSaving(false)
    return done
  }

  const discard = async () => {
    dirty.current = unkept.current = false
    try {
      await inTurn(() => fallback.current
        ? window.mail.keepDraft({ id: draftId, replaces: replaces.current, message: fallback.current }, true)
        : window.mail.discardDraft(draftId))
    } finally {
      window.close()
    }
  }

  useEffect(() => {
    editor.current!.innerHTML = initial.html
    answer.current = withAi ? editor.current!.firstElementChild as HTMLElement : null
    if (initial.to && !withAi) {
      editor.current!.focus()
      getSelection()?.collapse(editor.current!.firstChild ?? editor.current, 0)
    }
  }, [initial])

  /** The block the answer is in. It is gone when the person deleted everything. */
  const answerBlock = () => {
    if (!answer.current || !editor.current!.contains(answer.current)) {
      answer.current = document.createElement('div')
      editor.current!.prepend(answer.current)
    }
    return answer.current
  }

  useEffect(() => {
    let current = true
    // Without them, addresses can still be typed.
    window.mail.contacts(accountId).then((list) => { if (current) setContacts(list) }, () => {})
    return () => { current = false }
  }, [accountId])

  const showExtra = (name: Extra) => {
    setAdded(name)
    setExtra({ ...extra, [name]: '' })
  }
  const removeExtra = (name: Extra) => {
    if (extra[name]) touch()
    const { [name]: _, ...others } = extra
    setExtra(others)
  }

  useEffect(() => { document.title = subject || 'New message' }, [subject])

  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!dirty.current) return
      event.preventDefault()
      setAsking(true)
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [])

  const edit = <T,>(set: (value: T) => void) => (value: T) => {
    touch()
    set(value)
  }

  const attach = async (list: Iterable<File>) => {
    touch()
    try {
      const added = await Promise.all([...list].map(async (file): Promise<Attached> => ({
        key: crypto.randomUUID(), size: file.size, file: { filename: file.name, content: new Uint8Array(await file.arrayBuffer()) }
      })))
      setAttachments((old) => [...old, ...added])
      touch()
    } catch {
      setError('This can’t be attached. Folders have to be zipped first.')
    }
  }

  // Deleting everything would leave the line beside the quoted message. Done as an edit, so Ctrl+Z brings it all back.
  useEffect(() => {
    const box = editor.current!
    const onBeforeInput = (event: InputEvent) => {
      if (!event.inputType.startsWith('delete') || !allSelected(box)) return
      event.preventDefault()
      document.execCommand('insertHTML', false, '<div><br></div>')
    }
    box.addEventListener('beforeinput', onBeforeInput)
    return () => box.removeEventListener('beforeinput', onBeforeInput)
  }, [])

  const onPaste = (event: ClipboardEvent) => {
    const pasted = [...event.clipboardData.files]
    // Office programs offer a picture of copied text along with the text.
    if (pasted.length === 0 || event.clipboardData.types.includes('text/html')) return
    event.preventDefault()
    void attach(pasted.filter((f) => !f.type.startsWith('image/')))
    for (const image of pasted.filter((f) => f.type.startsWith('image/'))) {
      const reader = new FileReader()
      reader.onload = () => document.execCommand('insertImage', false, reader.result as string)
      reader.readAsDataURL(image)
    }
  }

  const onDrop = (event: DragEvent) => {
    if (event.dataTransfer.files.length === 0) return
    event.preventDefault()
    void attach(event.dataTransfer.files)
  }

  const send = async () => {
    if (sending || saving || writing) return
    setSending(true)
    setError(null)
    try {
      const failed = await inTurn(() => window.mail.send(latest.current().message, { id: draftId, replaces: replaces.current }))
      dirty.current = unkept.current = false
      if (failed.length === 0) window.close()
      else setProblems(failed)
    } catch (e) {
      setError((e as Error).message)
    }
    setSending(false)
  }

  if (problems) {
    return (
      <div className="reader-note" role="alert">
        <p><strong>Your message was sent, but:</strong></p>
        {problems.map((p) => <p key={p}>{p}</p>)}
        <button autoFocus onClick={() => window.close()}>Close</button>
      </div>
    )
  }

  // Without a submit button, pressing Enter in a field can't send the message by accident.
  return (
    <form className="compose" onSubmit={(e: FormEvent) => e.preventDefault()} onDrop={onDrop} onDragOver={(e) => e.dataTransfer.types.includes('Files') && e.preventDefault()}
      onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void send() } else if (e.key.toLowerCase() === 's' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void saveDraft() } }}>
      <fieldset disabled={sending} className="compose-head">
        <label><span>From</span>
          <select value={accountId} onChange={(e) => edit(setAccountId)(Number(e.target.value))}>
            {state.accounts.map((a: Account) => <option key={a.id} value={a.id}>{a.name} &lt;{a.email}&gt;</option>)}
          </select>
        </label>
        <div className="compose-to">
          <RecipientField label="To" autoFocus={!initial.to} value={to} contacts={contacts} onChange={edit(setTo)} />
          {EXTRA.filter((name) => extra[name] === undefined).map((name) => (
            <button key={name} type="button" className="link" onClick={() => showExtra(name)}>{name}</button>
          ))}
        </div>
        {EXTRA.filter((name) => extra[name] !== undefined).map((name) => (
          <RecipientField key={name} label={name} autoFocus={name === added} value={extra[name]!} contacts={contacts}
            onChange={(value) => edit(setExtra)({ ...extra, [name]: value })} onRemove={() => removeExtra(name)} />
        ))}
        <label><span>Subject</span><input value={subject} onChange={(e) => edit(setSubject)(e.target.value)} /></label>
        {account.protocol === 'pop3' && <p className="step-note">A copy will be kept only on this computer, as POP3 can't save it on the mail server.</p>}
      </fieldset>
      {withAi && <AiBar messageId={source!.message.id} disabled={sending} onWriting={setWriting}
        read={() => answerBlock().innerText} html={() => answerBlock().innerHTML}
        put={(html) => { answerBlock().innerHTML = html; editor.current!.scrollTop = 0; touch() }} />}
      <div className="compose-tools" role="toolbar" aria-label="Formatting">
        <Tool command="bold" label="Bold (Ctrl+B)"><b>B</b></Tool>
        <Tool command="italic" label="Italic (Ctrl+I)"><i>I</i></Tool>
        <Tool command="underline" label="Underline (Ctrl+U)"><u>U</u></Tool>
        <Tool command="strikeThrough" label="Strikethrough"><s>S</s></Tool>
        <Tool command="insertUnorderedList" label="Bulleted list" icon="bullets" />
        <Tool command="insertOrderedList" label="Numbered list" icon="numbers" />
        <Tool command="removeFormat" label="Clear formatting" icon="clear" />
      </div>
      {/* Its content belongs to the browser: React must not render anything into it. */}
      <div className="compose-body" ref={editor} contentEditable={!sending && !writing} aria-busy={writing} role="textbox" aria-multiline="true" aria-label="Message"
        onInput={touch} onPaste={onPaste} />
      {attachments.length > 0 && (
        <ul className="attachments" aria-label="Attachments">
          {attachments.map((a) => (
            <li key={a.key}>
              <Icon name="clip" /><span>{a.file.filename}</span><small>{fileSize(a.size)}</small>
              <button type="button" className="icon-button" disabled={sending} aria-label={`Remove ${a.file.filename}`} title="Remove"
                onClick={() => edit(setAttachments)(attachments.filter((x) => x !== a))}><Icon name="close" /></button>
            </li>
          ))}
        </ul>
      )}
      {error && <p className="form-error" role="alert">{error}</p>}
      <footer>
        <button type="button" className="primary" disabled={sending || saving || writing} title="Ctrl+Enter" onClick={send}>{sending ? 'Sending…' : 'Send'}</button>
        <button type="button" disabled={sending} onClick={() => files.current!.click()}><Icon name="clip" />Attach files</button>
        <button type="button" disabled={sending || saving} title="Ctrl+S" onClick={saveDraft}><Icon name="drafts" />{saving ? 'Saving…' : 'Save draft'}</button>
        <span role="status">{saved}</span>
        <input ref={files} type="file" multiple hidden onChange={(e) => { void attach([...e.target.files!]); e.target.value = '' }} />
      </footer>
      {asking && (
        <Modal onClose={() => setAsking(false)}>
          <div className="account-form">
            <h2>{draft || replaces.current !== null ? 'Save your changes to this draft?' : 'Save this message as a draft?'}</h2>
            <p>It has not been sent.</p>
            <footer>
              <button type="button" disabled={saving} onClick={discard}>Discard</button>
              <span role="status" />
              <button type="button" onClick={() => setAsking(false)}>Keep writing</button>
              <button type="button" data-focus className="primary" disabled={saving} onClick={async () => { if (await saveDraft()) window.close(); else setAsking(false) }}>{saving ? 'Saving…' : 'Save draft'}</button>
            </footer>
          </div>
        </Modal>
      )}
    </form>
  )
}

interface AiBarProps {
  messageId: number
  disabled: boolean
  onWriting(writing: boolean): void
  /** The answer in the editor, as text and as it is. */
  read(): string
  html(): string
  put(html: string): void
}

/** Has the answer written, and written again as the person asks. */
function AiBar({ messageId, disabled, onWriting, read, html, put }: AiBarProps) {
  const [wish, setWish] = useState('')
  const [writing, setWriting] = useState(false)
  const [reply, setReply] = useState<AiReply | null>(null)
  const [stopped, setStopped] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** What the last writing replaced. */
  const [before, setBefore] = useState<string | null>(null)

  const write = async () => {
    if (writing || disabled) return
    setWriting(true)
    onWriting(true)
    setError(null)
    setStopped(false)
    try {
      const result = await window.mail.writeReply(draftId, { messageId, wish, current: read().trim() })
      if (result) {
        setBefore(read().trim() ? html() : null)
        put(linesToHtml(result.text))
        setReply(result)
        setWish('')
      } else setStopped(true)
    } catch (e) {
      setError((e as Error).message)
    }
    setWriting(false)
    onWriting(false)
  }

  // The click on "AI reply" asked for it. React's second run in development joins the first.
  const first = useRef(write)
  useEffect(() => { void first.current() }, [])

  return (
    <section className="ai-bar" aria-label="AI reply">
      <Icon name="spark" />
      <input autoFocus value={wish} readOnly={writing} maxLength={4000} aria-label="What the reply should say or change"
        placeholder="What should it say or change? For example: yes, but after 3 pm" onChange={(e) => setWish(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey && !e.nativeEvent.isComposing) { e.preventDefault(); void write() } }} />
      {writing ? <button type="button" onClick={() => window.mail.stopReply(draftId)}>Stop</button>
        : <button type="button" disabled={disabled} onClick={write}>{error ? 'Try again' : reply ? 'Write again' : 'Write'}</button>}
      <p>
        {error ? <span className="summary-error" role="alert">{error}</span> : (
          <span role="status">
            {writing ? 'Writing the reply…' : stopped ? 'Stopped. Nothing was changed.'
              : reply && `Written by ${reply.model}.${reply.note && ` ${reply.note}`} Check it before you send it.`}
          </span>
        )}
        {before !== null && !writing && <button type="button" className="link" disabled={disabled} onClick={() => { put(before); setBefore(null) }}>Back to the previous version</button>}
        {reply?.plan && <span>Using ChatGPT plan. <a href={CHATGPT_USAGE} target="_blank" rel="noreferrer">Manage usage</a></span>}
      </p>
    </section>
  )
}

function Tool({ command, label, icon, children }: { command: string; label: string; icon?: IconName; children?: React.ReactNode }) {
  return (
    // Keeps the selection in the text while it is clicked.
    <button type="button" className="icon-button" aria-label={label} title={label} onMouseDown={(e) => e.preventDefault()}
      onClick={() => document.execCommand(command)}>
      {icon ? <Icon name={icon} /> : children}
    </button>
  )
}
