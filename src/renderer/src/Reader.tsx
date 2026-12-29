import { type MouseEvent, useEffect, useRef, useState } from 'react'
import { type ComposeKind, replyRecipients } from '../../shared/compose.ts'
import type { Account, Address, Folder, MessageDetail, Tag, TagRule } from '../../shared/types.ts'
import { displayName, fileSize, fullAddress, fullDate, isDraft } from './format.ts'
import { Icon } from './Icon.tsx'
import { MessageBody } from './MessageBody.tsx'
import type { Action } from './MessageMenu.tsx'
import { Stamp } from './Stamp.tsx'
import { SummaryPanel, useSummary } from './Summary.tsx'
import { TagChips, tagsOn } from './Tags.tsx'

interface Props {
  id: number
  accounts: Account[]
  folders: Folder[]
  tags: Tag[]
  /** Changes whenever anything about the mail did. */
  revision: number
  /** Read state from the list, which is newer than the loaded message. */
  seen: boolean | undefined
  onCompose(kind: ComposeKind): void
  onAction(action: Action, message: MessageDetail): void
  onError(message: string): void
  onSettings(): void
  /** This draft was replaced by a newer one, or sent. */
  onGone(): void
}

export function Reader({ id, accounts, folders, tags, revision, seen, onCompose, onAction, onError, onSettings, onGone }: Props) {
  const [message, setMessage] = useState<MessageDetail | null>(null)
  const [keywords, setKeywords] = useState<string[]>([])
  const [flagged, setFlagged] = useState(false)
  const [tagRules, setTagRules] = useState<TagRule[]>([])
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const summary = useSummary(id, message !== null)

  useEffect(() => {
    let current = true
    setError(null)
    window.mail.message(id).then(
      (loaded) => {
        if (!current) return
        setMessage(loaded)
        setKeywords(loaded.keywords)
        setFlagged(loaded.flagged)
        if (!loaded.seen) window.mail.setSeen([id], true).catch((e: Error) => onError(e.message))
      },
      (e: Error) => current && setError(e.message)
    )
    return () => { current = false }
  }, [id, attempt, onError])

  // The list may not have this message any more, such as after taking off the tag it is filtered by.
  const loaded = message !== null
  const draft = message !== null && isDraft(message, folders)
  useEffect(() => {
    let current = true
    window.mail.tagRules(id).then((rules) => { if (current) setTagRules(rules) }, () => {})
    return () => { current = false }
  }, [id, revision])

  const gone = useRef(onGone)
  gone.current = onGone
  useEffect(() => {
    if (loaded) window.mail.message(id).then((m) => { setKeywords(m.keywords); setFlagged(m.flagged) }, () => { if (draft) gone.current() })
  }, [id, loaded, draft, revision])

  if (error) {
    return (
      <div className="reader-note" role="alert">
        <p>{error}</p>
        <button onClick={() => setAttempt(attempt + 1)}>Try again</button>
      </div>
    )
  }
  if (!message) return <p className="reader-note" role="status">Loading message…</p>

  const account = accounts.find((a) => a.id === message.accountId)
  const folder = folders.find((f) => f.id === message.folderId)
  const junk = folder?.specialUse === '\\Junk'
  // Mail servers learn from what is moved into and out of Junk. POP3 accounts and some servers have no such folder.
  const spamTarget = draft || folder?.specialUse === '\\Sent' ? undefined
    : folders.find((f) => f.accountId === message.accountId && f.specialUse === (junk ? '\\Inbox' : '\\Junk') && f.selectable)
  const summaries = !draft && (account?.ai ?? 'off') !== 'off'
  const others = replyRecipients(message, [], account?.email ?? '', true).cc.length > 0
  const isSeen = seen ?? message.seen
  const toggleSeen = () => window.mail.setSeen([id], !isSeen).catch((e: Error) => onError(e.message))
  const star = flagged ? 'Mark as not important' : 'Mark as important'
  const toggleStar = () => {
    setFlagged(!flagged)
    window.mail.setFlagged([id], !flagged).catch((e: Error) => { setFlagged(flagged); onError(e.message) })
  }
  // The next message opens in its place, and the second half of a double click must not hit that one.
  const once = (event: MouseEvent, action: Action) => { if (event.detail < 2) onAction(action, message) }
  const save = (index: number) => window.mail.saveAttachment(id, index).catch((e: Error) => onError(e.message))

  return (
    <article className="message">
      <header className="envelope">
        <div className="envelope-text">
          <h2>{message.subject || '(no subject)'}</h2>
          <p className="sender"><strong>{displayName(message.from)}</strong>{message.from.name && <span>{message.from.address}</span>}</p>
          <Recipients label="To" people={message.to} />
          <Recipients label="Cc" people={message.cc} />
          <TagChips tags={tagsOn([{ keywords }], tags)} rules={tagRules} />
          <p className="envelope-foot">
            <time dateTime={new Date(message.date).toISOString()}>{fullDate(message.date)}</time>
            <button className="link" onClick={toggleSeen}>{isSeen ? 'Mark as unread' : 'Mark as read'}</button>
          </p>
        </div>
        {account && <Stamp account={account} large />}
        <div className="answer">
          <div>
            {draft ? <button className="primary" onClick={() => onCompose('draft')}><Icon name="pencil" />Continue writing</button> : <>
            <button title="Ctrl+R" onClick={() => onCompose('reply')}><Icon name="reply" />Reply</button>
            {others && <button title="Ctrl+Shift+R" onClick={() => onCompose('replyAll')}><Icon name="replyAll" />Reply all</button>}
            <button title="Ctrl+L" onClick={() => onCompose('forward')}><Icon name="forward" />Forward</button>
            {summaries && <button disabled={!!summary.progress} onClick={summary.show}><Icon name="spark" />Summarize</button>}
            {summaries && <button title="Opens a reply written by AI, which you can change before sending" onClick={() => window.mail.aiReply(id).catch((e: Error) => onError(e.message))}><Icon name="spark" />AI reply</button>}
            </>}
            {spamTarget && (
              <button title={junk ? 'Moves it back to the inbox' : 'Moves it to the Junk folder'} onClick={(e) => once(e, { moveTo: spamTarget.id })}>
                <Icon name={junk ? 'inbox' : 'junk'} />{junk ? 'Not spam' : 'Mark as spam'}
              </button>
            )}
            <button title="Del" onClick={(e) => once(e, 'delete')}><Icon name="trash" />Delete</button>
          </div>
          <button className="star" aria-label={star} title={star} aria-pressed={flagged} onClick={toggleStar}><Icon name="star" /></button>
        </div>
      </header>
      {message.attachments.length > 0 && (
        <ul className="attachments" aria-label="Attachments">
          {message.attachments.map((a) => (
            <li key={a.index}>
              <button onClick={() => save(a.index)} title={`Save ${a.filename}`}>
                <Icon name="clip" /><span>{a.filename}</span><small>{fileSize(a.size)}</small>
              </button>
            </li>
          ))}
        </ul>
      )}
      {summaries && <SummaryPanel state={summary} onSettings={onSettings} />}
      <MessageBody message={message} showImages={(junk ? account?.showImagesInJunk : account?.showImages) ?? false} />
    </article>
  )
}

function Recipients({ label, people }: { label: string; people: Address[] }) {
  if (people.length === 0) return null
  const all = people.map(fullAddress).join(', ')
  return <p className="recipients" title={all}>{label} {all}</p>
}
