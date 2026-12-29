import { type KeyboardEvent, type MouseEvent, type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Account, Folder, MessageSummary, Tag, View } from '../../shared/types.ts'
import { displayName, shortDate, isDraft } from './format.ts'
import { Icon, type IconName } from './Icon.tsx'
import { MessageMenu, toggleTag, type Action } from './MessageMenu.tsx'
import { TagChips, tagsOn } from './Tags.tsx'

interface Props {
  title: string
  /** Newest first, whatever order they are shown in. */
  messages: MessageSummary[]
  /** The open folder. */
  view: View
  /** Changes when `messages` is a different list, not just an updated one. */
  listKey: string
  /** The setting. Search results and tagged messages are never `grouped`, so that every match shows. */
  threads: boolean
  grouped: boolean
  newestAtBottom: boolean
  accounts: Account[]
  folders: Folder[]
  tags: Tag[]
  /** Shows only messages with this tag. */
  tag: Tag | undefined
  selected: number | null
  search: string
  busy: boolean
  unread: number
  /** Unread messages listed here that belong to accounts left out of the total. */
  uncounted: number
  markingRead: boolean
  canLoadOlder: boolean
  loadingOlder: boolean
  onSearch(text: string): void
  onTag(keyword: string | null): void
  onManageTags(): void
  onSelect(id: number): void
  onAction(action: Action, messages: MessageSummary[]): void
  onRefresh(): void
  onMarkAllRead(): void
  onToggleSort(): void
  onToggleThreads(): void
  /** Shows only important messages. */
  starred: boolean
  onToggleStarred(): void
  /** Shows only messages that were unread when the filter was turned on, or arrived since. */
  unreadOnly: boolean
  onToggleUnread(): void
  onOlder(): void
  /** Set to a function that finds the message to open once the given ones are gone. */
  following: RefObject<((gone: number[]) => number | null) | null>
}

interface RowData {
  message: MessageSummary
  /** On the newest message of a conversation: all its messages, newest first. */
  thread?: MessageSummary[]
  open: boolean
  isReply: boolean
}

/** The messages a row stands for: all of them for a closed conversation. */
const covered = (r: RowData) => (r.thread && !r.open ? r.thread : [r.message])

/** Those that deleting, marking and picking the row applies to. A closed conversation leaves your copies in Sent alone. */
const affected = (r: RowData) => (r.thread && !r.open ? r.thread.filter((m) => !m.fromSent) : [r.message])

/** One row per message, except that a closed conversation is a single row. Newest first. */
function toRows(messages: MessageSummary[], grouped: boolean, open: Set<number>): RowData[] {
  if (!grouped) return messages.map((message) => ({ message, open: false, isReply: false }))
  return [...Map.groupBy(messages, (m) => m.thread).values()].flatMap((thread) => {
    const [newest, ...earlier] = thread
    if (earlier.length === 0) return [{ message: newest!, open: false, isReply: false }]
    const isOpen = open.has(newest!.thread)
    return [
      { message: newest!, thread, open: isOpen, isReply: false },
      ...(isOpen ? earlier.map((message) => ({ message, open: false, isReply: true })) : [])
    ]
  })
}

export function MessageList(props: Props) {
  const { title, accounts, tags, tag, selected, search, busy, newestAtBottom, starred, unreadOnly } = props
  const [open, setOpen] = useState<Set<number>>(new Set())
  const rows = useMemo(() => {
    const rows = toRows(props.messages, props.grouped, open)
    return newestAtBottom ? rows.reverse() : rows
  }, [props.messages, props.grouped, open, newestAtBottom])
  // A closed conversation stands in for the messages it hides.
  const isSelected = (r: RowData) => covered(r).some((m) => m.id === selected)
  const active = rows.find(isSelected)
  // The next one down that stays, or else the next one up. A closed conversation goes on with what is left of it.
  useEffect(() => {
    props.following.current = (gone) => {
      const from = active ? rows.indexOf(active) : -1
      if (from < 0) return null
      const received = new Set(own.filter((m) => !gone.includes(m.id)).map((m) => m.thread))
      for (const r of [...rows.slice(from), ...rows.slice(0, from).reverse()]) {
        const left = covered(r).find((m) => !gone.includes(m.id) && (!m.fromSent || received.has(m.thread)))
        if (left) return left.id
      }
      return null
    }
  })
  const list = useRef<HTMLDivElement>(null)
  const { onScroll } = useScrollPosition(list, rows, props.listKey, newestAtBottom)

  // Picking several messages to act on is separate from `selected`, the one being read.
  const [selecting, setSelecting] = useState(false)
  const [picks, setPicks] = useState<Set<number>>(new Set())
  const [menu, setMenu] = useState<{ ids: Set<number>; x: number; y: number } | null>(null)
  /** Where a range picked with Shift starts. */
  const anchor = useRef<number | null>(null)
  // Leaves out messages that have gone since.
  const picked = useMemo(() => props.messages.filter((m) => picks.has(m.id)), [props.messages, picks])
  const picking = selecting || picked.length > 0
  /** Everything in this folder itself. */
  const own = useMemo(() => props.messages.filter((m) => !m.fromSent), [props.messages])
  const isPicked = (r: RowData) => affected(r).every((m) => picks.has(m.id))

  const stopPicking = () => {
    setSelecting(false)
    setPicks(new Set())
  }
  useEffect(() => {
    setPicks(new Set())
    setMenu(null)
    anchor.current = null
  }, [props.listKey])
  useEffect(() => setSelecting(false), [props.view])

  const togglePick = (r: RowData) => {
    // The first Ctrl+click adds to the message being read.
    const next = new Set(picking || !active ? picks : affected(active).map((m) => m.id))
    const remove = picking && isPicked(r)
    for (const m of affected(r)) remove ? next.delete(m.id) : next.add(m.id)
    setPicks(next)
  }

  const onRowClick = (r: RowData, event: MouseEvent) => {
    const add = event.ctrlKey || event.metaKey || selecting
    if (event.shiftKey) {
      const to = rows.indexOf(r)
      const start = anchor.current ?? active?.message.id
      const from = rows.findIndex((row) => covered(row).some((m) => m.id === start))
      const range = from < 0 ? [r] : rows.slice(Math.min(from, to), Math.max(from, to) + 1)
      setPicks(new Set([...(add ? picks : []), ...range.flatMap(affected).map((m) => m.id)]))
      // The start stays, so another Shift+click adjusts the same range.
      anchor.current = from < 0 ? r.message.id : start!
      return
    }
    anchor.current = r.message.id
    if (add) return togglePick(r)
    setPicks(new Set())
    props.onSelect(r.message.id)
    if (r.thread) setThreadOpen(r.message.thread, true)
  }

  const onContextMenu = (event: MouseEvent) => {
    event.preventDefault()
    const element = (event.target as Element).closest('.row')
    // The keyboard's menu key has no row under it, unlike a right click.
    const byKeyboard = !element && event.button !== 2
    const row = byKeyboard ? active : rows.find((r) => `message-${r.message.id}` === element?.id)
    const usePicks = picked.length > 0 && (byKeyboard || (!!row && isPicked(row)))
    if (!row && !usePicks) return
    const box = byKeyboard ? document.getElementById(`message-${row?.message.id}`)?.getBoundingClientRect() : undefined
    setMenu({
      ids: new Set((usePicks ? picked : affected(row!)).map((m) => m.id)),
      x: box ? box.left + 24 : event.clientX, y: box ? box.bottom : event.clientY
    })
  }

  const menuTargets = menu ? props.messages.filter((m) => menu.ids.has(m.id)) : []

  useEffect(() => {
    if (selected !== null) document.getElementById(`message-${selected}`)?.scrollIntoView({ block: 'nearest' })
  }, [selected])

  const setThreadOpen = (thread: number, isOpen: boolean) => {
    const next = new Set(open)
    if (isOpen) next.add(thread)
    else next.delete(thread)
    setOpen(next)
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape' && picking) return stopPicking()
    if (event.key === 'a' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault()
      return setPicks(new Set(own.map((m) => m.id)))
    }
    if (event.key === ' ' && selecting && active) {
      event.preventDefault()
      return togglePick(active)
    }
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      if (active?.thread || active?.isReply) setThreadOpen(active.message.thread, event.key === 'ArrowRight')
      return
    }
    if (/^[0-9]$/.test(event.key) && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const targets = picked.length > 0 ? picked : active ? affected(active) : []
      const chosen = tags[Number(event.key) - 1]
      if (targets.length === 0) return
      if (event.key === '0') props.onAction('untag', targets)
      else if (chosen) props.onAction(toggleTag(targets, chosen), targets)
      return
    }
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key]
    if (!step || rows.length === 0) return
    event.preventDefault()
    const index = rows.findIndex(isSelected)
    const newest = newestAtBottom ? rows.length - 1 : 0
    const next = index < 0 ? newest : Math.min(rows.length - 1, Math.max(0, index + step))
    anchor.current = rows[next]!.message.id
    if (!selecting) setPicks(new Set())
    props.onSelect(rows[next]!.message.id)
  }

  const onDeleteKey = useRef(() => {})
  onDeleteKey.current = () => {
    const focus = document.activeElement
    if (menu || document.querySelector('dialog[open]') || focus?.closest('.sidebar, textarea, select, input:not([type="checkbox"])')) return
    if (picked.length > 0) return props.onAction('delete', picked)
    // In the list a closed conversation is one row. Elsewhere it is about the message being read.
    if (active && list.current?.contains(focus)) return props.onAction('delete', affected(active))
    if (selected !== null) window.mail.message(selected).then((m) => props.onAction('delete', [m]), () => {})
  }
  useEffect(() => window.mail.onDeleteKey(() => onDeleteKey.current()), [])

  const older = props.canLoadOlder && (
    <button className="older" disabled={props.loadingOlder} onClick={props.onOlder}>
      {props.loadingOlder ? 'Loading…' : 'Load older messages'}
    </button>
  )
  const sortLabel = newestAtBottom ? 'Newest at the bottom. Click to put the newest on top.' : 'Newest on top. Click to put the newest at the bottom.'

  return (
    <section className="list" aria-label={title}>
      <header>
        <h1>{title}</h1>
        <button className="icon-button" aria-label="Show only unread mail" title={unreadOnly ? 'Showing only unread mail. Click to show all.' : 'Show only unread mail'}
          aria-pressed={unreadOnly} onClick={props.onToggleUnread}>
          <Icon name="unread" />
        </button>
        <button className="icon-button star-filter" aria-label="Show only important mail" title={starred ? 'Showing only important mail. Click to show all.' : 'Show only important mail'}
          aria-pressed={starred} onClick={props.onToggleStarred}>
          <Icon name="star" />
        </button>
        <button className="icon-button" aria-label="Group replies together" title="Group replies together" aria-pressed={props.threads}
          onClick={props.onToggleThreads}>
          <Icon name="threads" />
        </button>
        <button className="icon-button" aria-label={sortLabel} title={sortLabel} onClick={props.onToggleSort}>
          <Icon name={newestAtBottom ? 'newestBottom' : 'newestTop'} />
        </button>
        <button className={`icon-button${busy ? ' spinning' : ''}`} aria-label="Check for new mail" title="Check for new mail"
          disabled={busy} onClick={props.onRefresh}>
          <Icon name="refresh" />
        </button>
        <div className="list-find">
          <input type="search" placeholder="Search sender or subject" aria-label="Search sender or subject"
            value={search} onChange={(e) => props.onSearch(e.target.value)} />
          {tags.length > 0 && (
            <select aria-label="Show only mail with a tag" title="Show only mail with a tag" value={tag?.keyword ?? ''}
              style={tag && { borderColor: tag.color, boxShadow: `inset 4px 0 0 ${tag.color}` }}
              onChange={(e) => props.onTag(e.target.value || null)}>
              <option value="">Any tag</option>
              {tags.map((t) => <option key={t.id} value={t.keyword}>{t.name}</option>)}
            </select>
          )}
        </div>
        {picking ? (
          <div className="list-bar">
            <input type="checkbox" aria-label="Select all messages shown" title="Select all messages shown"
              checked={picked.length > 0 && own.every((m) => picks.has(m.id))}
              ref={(box) => { if (box) box.indeterminate = picked.length > 0 && !own.every((m) => picks.has(m.id)) }}
              onChange={(e) => setPicks(new Set(e.target.checked ? own.map((m) => m.id) : []))} />
            <span className="picked-count" role="status">{picked.length} selected</span>
            <button className="actions" aria-haspopup="menu" disabled={picked.length === 0}
              onClick={(e) => {
                const box = e.currentTarget.getBoundingClientRect()
                setMenu(menu ? null : { ids: new Set(picked.map((m) => m.id)), x: box.left, y: box.bottom + 4 })
              }}>
              Actions<Icon name="chevron" />
            </button>
            <button className="link" onClick={stopPicking}>Done</button>
          </div>
        ) : (
        <div className="list-bar">
          <span title={props.unread > 0 && props.uncounted > 0 ? `Plus ${props.uncounted} in accounts that are left out of the total` : undefined}>
            {props.unread > 0 ? `${props.unread} unread` : props.uncounted > 0 ? `${props.uncounted} unread, not counted` : 'No unread messages'}
          </span>
          {/* It covers the whole folder, so it would mislead beside search results. */}
          {props.unread + props.uncounted > 0 && !search && !tag && !starred && (
            <button className="link" disabled={props.markingRead} onClick={props.onMarkAllRead}>
              {props.markingRead ? 'Marking as read…' : 'Mark all as read'}
            </button>
          )}
          {rows.length > 0 && <button className="link" onClick={() => setSelecting(true)}>Select</button>}
        </div>
        )}
      </header>
      <div className={`rows${newestAtBottom ? ' newest-at-bottom' : ''}${selecting ? ' selecting' : ''}`} ref={list} onScroll={onScroll} role="listbox" tabIndex={0} aria-label="Messages" onKeyDown={onKeyDown}
        aria-multiselectable onContextMenu={onContextMenu}
        aria-activedescendant={active && `message-${active.message.id}`}>
        {newestAtBottom && older}
        {rows.map((r) => (
          <Row key={r.message.id} row={r} tags={tags} account={accounts.find((a) => a.id === r.message.accountId)} selected={picking ? isPicked(r) : isSelected(r)}
            checkbox={selecting ? (isPicked(r) ? 'all' : affected(r).some((m) => picks.has(m.id)) ? 'some' : 'none') : undefined}
            menuOpen={covered(r).some((m) => menu?.ids.has(m.id))}
            onClick={(event) => onRowClick(r, event)}
            onOpen={isDraft(r.message, props.folders) ? () => props.onAction({ compose: 'draft' }, [r.message]) : undefined}
            onAction={(action) => props.onAction(action, affected(r))}
            onToggle={() => setThreadOpen(r.message.thread, !r.open)} />
        ))}
        {rows.length === 0 && (
          <p className="empty">
            {props.folders.find((f) => f.id === props.view)?.local && !search && !tag && !starred && !unreadOnly ? 'Mail you send from this app will be here. It is kept only on this computer.'
              : unreadOnly && !search && !tag ? `No downloaded messages are ${starred ? 'both unread and marked important' : 'unread'}.`
              : starred && !search && !tag ? 'No downloaded messages are marked important. Load older messages to look further back.'
              : search || tag ? 'No downloaded messages match. Load older messages to search further back.'
              : busy ? 'Checking for mail…' : 'No messages here.'}
          </p>
        )}
        {!newestAtBottom && older}
      </div>
      {menu && menuTargets.length > 0 && (
        <MessageMenu messages={menuTargets} accounts={accounts} folders={props.folders} tags={tags} onManageTags={props.onManageTags} x={menu.x} y={menu.y}
          onClose={() => setMenu(null)} onAction={(action) => props.onAction(action, menuTargets)} />
      )}
    </section>
  )
}

/**
 * Starts each list at its newest message. With the newest at the bottom it also stays there as mail
 * arrives, and holds the visible messages still when older ones are added above them.
 */
function useScrollPosition(list: RefObject<HTMLDivElement | null>, rows: RowData[], listKey: string, newestAtBottom: boolean) {
  const shown = useRef('')
  const position = useRef<{ atBottom: boolean; id: string; top: number }>({ atBottom: true, id: '', top: 0 })

  const remember = () => {
    const box = list.current!
    const edge = box.offsetTop + box.scrollTop
    const row = [...box.querySelectorAll<HTMLElement>('.row')].find((r) => r.offsetTop + r.offsetHeight > edge)
    position.current = {
      atBottom: box.scrollHeight - box.scrollTop - box.clientHeight < 8,
      id: row?.id ?? '', top: (row?.offsetTop ?? 0) - box.scrollTop
    }
  }

  useLayoutEffect(() => {
    const box = list.current!
    const key = `${listKey} ${newestAtBottom}`
    if (shown.current !== key) {
      shown.current = key
      box.scrollTop = newestAtBottom ? box.scrollHeight : 0
    } else if (newestAtBottom) {
      const row = document.getElementById(position.current.id)
      if (position.current.atBottom) box.scrollTop = box.scrollHeight
      else if (row) box.scrollTop = row.offsetTop - position.current.top
    }
    if (newestAtBottom) remember()
  }, [rows, listKey, newestAtBottom])

  return { onScroll: newestAtBottom ? remember : undefined }
}

function Row({ row, tags, account, selected, checkbox, menuOpen, onClick, onOpen, onAction, onToggle }: {
  row: RowData
  tags: Tag[]
  account?: Account
  selected: boolean
  /** How much of the row is picked, while checkboxes are shown. */
  checkbox?: 'all' | 'some' | 'none'
  menuOpen: boolean
  onClick(event: MouseEvent): void
  /** For a double click. */
  onOpen?(): void
  onAction(action: Action): void
  onToggle(): void
}) {
  const { message: m, thread, open, isReply } = row
  const messages = affected(row)
  const unread = messages.some((c) => !c.seen)
  const important = messages.some((c) => c.flagged)
  const tagged = tagsOn(messages, tags)
  const which = messages.length > 1 ? ` all ${messages.length} messages` : ''
  const senders = [...new Set(covered(row).toReversed().map((c) => (c.fromSent ? 'You' : displayName(c.from))))].join(', ')
  return (
    <div id={`message-${m.id}`} role="option" aria-selected={selected} onClick={onClick}
      onDoubleClick={(e) => { if (!checkbox && !(e.target as Element).closest('button')) onOpen?.() }}
      className={`row ink-${account?.color ?? 0}${unread ? ' unread' : ''}${isReply ? ' reply' : ''}${tagged.length > 0 ? ' tagged' : ''}${menuOpen ? ' menu-open' : ''}`} title={`${m.subject || '(no subject)'}${account ? `\nIn ${account.email}` : ''}`}>
      {checkbox && (
        <input type="checkbox" tabIndex={-1} aria-hidden="true" readOnly checked={checkbox === 'all'}
          ref={(box) => { if (box) box.indeterminate = checkbox === 'some' }} />
      )}
      <span className="from">{senders}{unread && <span className="visually-hidden">, unread</span>}</span>
      <time dateTime={new Date(m.date).toISOString()}>{shortDate(m.date)}</time>
      <span className="subject">{m.subject || '(no subject)'}</span>
      <span className="marks">
        {checkbox && important && <><Icon name="star" /><span className="visually-hidden">Important</span></>}
        {m.fromSent && (open || isReply) && <span title="You sent this. It is in the Sent folder."><Icon name="sent" /></span>}
        {covered(row).some((c) => c.hasAttachments) && <Icon name="clip" />}
        {thread && (
          <button className="thread-toggle" tabIndex={-1} aria-expanded={open} title={open ? 'Hide earlier messages' : 'Show earlier messages'}
            aria-label={`${thread.length} messages in this conversation`} onClick={(e) => { e.stopPropagation(); onToggle() }}>
            {thread.length}<Icon name="chevron" />
          </button>
        )}
        {/* While ticking messages, the Actions menu is the way to change them. */}
        {!checkbox && <>
          <RowButton icon="star" label={`Mark${which} as ${important ? 'not important' : 'important'}`} pressed={important}
            onClick={() => onAction(important ? 'unimportant' : 'important')} />
          <RowButton icon={messages.length > 1 ? 'trashAll' : 'trash'} label={`Delete${which}`} onClick={() => onAction('delete')} />
        </>}
      </span>
      <TagChips tags={tagged} />
    </div>
  )
}

function RowButton({ icon, label, pressed, onClick }: { icon: IconName; label: string; pressed?: boolean; onClick(): void }) {
  return (
    <button className={`row-button row-${icon}`} tabIndex={-1} aria-label={label} title={label} aria-pressed={pressed}
      // Keeps the focus, and with it the arrow keys, on the list.
      onMouseDown={(e) => e.preventDefault()}
      onClick={(e) => {
        e.stopPropagation()
        // The second half of a double click would hit the message that moved up after a deletion.
        if (e.detail < 2) onClick()
      }}>
      <Icon name={icon} />
    </button>
  )
}
