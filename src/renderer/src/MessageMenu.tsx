import { type KeyboardEvent, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ComposeKind } from '../../shared/compose.ts'
import { MARKS } from '../../shared/folders.ts'
import type { Account, Folder, MessageSummary, Tag } from '../../shared/types.ts'
import { folderName, isDraft, isSpecial, isVisible } from './format.ts'
import { folderIcon, Icon } from './Icon.tsx'
import { tagsOn } from './Tags.tsx'

type Mark = 'read' | 'unread' | 'important' | 'unimportant'
export type Action = Mark | 'delete' | 'untag' | { compose: ComposeKind } | { moveTo: number } | { tag: number; on: boolean }

/** Only what would change something: a mixed selection offers both directions. */
function marksFor(messages: MessageSummary[]): [Mark, string][] {
  return [
    ...(messages.some((m) => !m.seen) ? [['read', 'Mark as read'] as [Mark, string]] : []),
    ...(messages.some((m) => m.seen) ? [['unread', 'Mark as unread'] as [Mark, string]] : []),
    ...(messages.some((m) => !m.flagged) ? [['important', 'Mark as important'] as [Mark, string]] : []),
    ...(messages.some((m) => m.flagged) ? [['unimportant', 'Mark as not important'] as [Mark, string]] : [])
  ]
}

export const hasTag = (messages: MessageSummary[], tag: Tag): boolean => messages.every((m) => m.keywords.includes(tag.keyword))

/** Puts the tag on all messages, or takes it off when all have it. */
export const toggleTag = (messages: MessageSummary[], tag: Tag): Action => ({ tag: tag.id, on: !hasTag(messages, tag) })

/** The folders of one account as the sidebar shows them, without the one all messages are already in. */
function targetsFor(messages: MessageSummary[], folders: Folder[]): Folder[] {
  const { accountId, folderId } = messages[0]!
  const current = messages.every((m) => m.folderId === folderId) ? folderId : undefined
  return folders.filter((f) =>
    f.accountId === accountId && f.id !== current && !f.local && !MARKS.includes(f.specialUse ?? '') && isVisible(f, folders))
}

interface Props {
  messages: MessageSummary[]
  accounts: Account[]
  folders: Folder[]
  tags: Tag[]
  x: number
  y: number
  onAction(action: Action): void
  onManageTags(): void
  onClose(): void
}

export function MessageMenu({ messages, accounts, folders, tags, x, y, onAction, onManageTags, onClose }: Props) {
  const [panel, setPanel] = useState<'folders' | 'tags' | null>(null)
  const oneAccount = messages.every((m) => m.accountId === messages[0]!.accountId)
  // POP3 accounts have no folder besides the inbox.
  const movable = accounts.some((a) => a.protocol === 'imap' && messages.some((m) => m.accountId === a.id))
    && !messages.some((m) => folders.find((f) => f.id === m.folderId)?.local)
  const hover = useRef<ReturnType<typeof setTimeout>>(undefined)
  const menu = useRef<HTMLDivElement>(null)
  const close = useRef(onClose)
  close.current = onClose

  useLayoutEffect(() => {
    const box = menu.current!
    box.style.left = `${Math.max(4, Math.min(x, innerWidth - box.offsetWidth - 4))}px`
    box.style.top = `${Math.max(4, Math.min(y, innerHeight - box.offsetHeight - 4))}px`
  }, [x, y])

  useLayoutEffect(() => {
    const before = document.activeElement as HTMLElement | null
    menu.current!.focus()
    return () => before?.focus({ preventScroll: true })
  }, [])

  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Element
      // The button that opened the menu closes it itself.
      if (!menu.current?.contains(target) && !target.closest('[aria-haspopup="menu"]')) close.current()
    }
    const dismiss = () => close.current()
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('resize', dismiss)
    // Also covers a click into the message, whose frame keeps its events to itself.
    window.addEventListener('blur', dismiss)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('resize', dismiss)
      window.removeEventListener('blur', dismiss)
    }
  }, [])

  useEffect(() => () => clearTimeout(hover.current), [])

  const showPanel = (next: typeof panel) => {
    clearTimeout(hover.current)
    setPanel(next)
    // The panel had the focus and is about to go.
    if (!next && panel) menu.current!.focus()
  }
  /** Follows the mouse with a delay, so crossing another item on the way to a panel doesn't close it. */
  const hoverPanel = (next: typeof panel) => {
    clearTimeout(hover.current)
    if (next !== panel) hover.current = setTimeout(() => showPanel(next), panel ? 300 : 120)
  }

  const choose = (action: Action) => {
    onClose()
    onAction(action)
  }

  const onKeyDown = (event: KeyboardEvent) => {
    event.stopPropagation()
    const box = (event.target as Element).closest('.menu')!
    const inPanel = box !== menu.current
    const typed = event.target instanceof HTMLInputElement && event.target.value !== ''
    if (inPanel && (event.key === 'Escape' || (event.key === 'ArrowLeft' && !typed))) {
      event.preventDefault()
      const item = menu.current!.querySelector<HTMLElement>('.submenu[aria-expanded="true"]')
      showPanel(null)
      return item?.focus()
    }
    if (event.key === 'ArrowRight' && (event.target as Element).matches('.submenu')) {
      event.preventDefault()
      return (event.target as HTMLElement).click()
    }
    if (event.key === 'Escape' || event.key === 'Tab') {
      event.preventDefault()
      return onClose()
    }
    // In the text field these move the cursor.
    if (event.target instanceof HTMLInputElement && (event.key === 'Home' || event.key === 'End')) return
    const items = [...box.querySelectorAll<HTMLButtonElement>('button:enabled')].filter((b) => b.closest('.menu') === box)
    if (items.length === 0) return
    const at = items.indexOf(document.activeElement as HTMLButtonElement)
    const next = { ArrowDown: (at + 1) % items.length, ArrowUp: (at <= 0 ? items.length : at) - 1, Home: 0, End: items.length - 1 }[event.key]
    if (next === undefined) return
    event.preventDefault()
    items[next]!.focus()
  }

  return (
    <div className="menu" role="menu" tabIndex={-1} ref={menu} onKeyDown={onKeyDown} onContextMenu={(e) => e.preventDefault()}>
      {messages.length > 1 && <p>{messages.length} messages</p>}
      {messages.length === 1 && (isDraft(messages[0]!, folders) ? [['draft', 'Continue writing']] as const : [['reply', 'Reply'], ['replyAll', 'Reply all'], ['forward', 'Forward']] as const).map(([compose, label]) => (
        <button key={compose} role="menuitem" tabIndex={-1} onPointerEnter={() => hoverPanel(null)} onClick={() => choose({ compose })}>{label}</button>
      ))}
      {messages.length === 1 && <hr />}
      {marksFor(messages).map(([mark, label]) => (
        <button key={mark} role="menuitem" tabIndex={-1} onPointerEnter={() => hoverPanel(null)} onClick={() => choose(mark)}>{label}</button>
      ))}
      <button role="menuitem" tabIndex={-1} className="submenu" aria-haspopup="menu" aria-expanded={panel === 'tags'}
        onPointerEnter={() => hoverPanel('tags')} onClick={() => showPanel('tags')}>
        Tag<Icon name="chevron" />
      </button>
      {movable && (
        <button role="menuitem" tabIndex={-1} className="submenu" disabled={!oneAccount} aria-haspopup="menu" aria-expanded={panel === 'folders'}
          onPointerEnter={() => hoverPanel('folders')} onClick={() => showPanel('folders')}>
          <span>Move to folder{!oneAccount && <small>Select mail from one account only</small>}</span><Icon name="chevron" />
        </button>
      )}
      <button role="menuitem" tabIndex={-1} className="danger-link" onPointerEnter={() => hoverPanel(null)} onClick={() => choose('delete')}>Delete</button>
      {panel === 'tags' && (
        <TagMenu messages={messages} tags={tags} onEnter={() => hoverPanel('tags')} onChoose={choose}
          onManage={() => { onClose(); onManageTags() }} />
      )}
      {panel === 'folders' && (
        <FolderMenu folders={targetsFor(messages, folders)} onEnter={() => hoverPanel('folders')} onChoose={(moveTo) => choose({ moveTo })} />
      )}
    </div>
  )
}

/** Puts a panel beside the menu item that opened it. */
function usePanel() {
  const panel = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const box = panel.current!
    const parent = box.parentElement!.getBoundingClientRect()
    const item = box.parentElement!.querySelector('.submenu[aria-expanded="true"]')!.getBoundingClientRect()
    // On the left where the right side has no room. The slight overlap leaves no gap for the mouse to fall into.
    const right = parent.right - 3
    box.style.left = `${Math.max(4, right + box.offsetWidth + 4 <= innerWidth ? right : parent.left - box.offsetWidth + 3)}px`
    box.style.top = `${Math.max(4, Math.min(item.top - 6, innerHeight - box.offsetHeight - 4))}px`
  }, [])
  return panel
}

function TagMenu({ messages, tags, onEnter, onChoose, onManage }: {
  messages: MessageSummary[]
  tags: Tag[]
  onEnter(): void
  onChoose(action: Action): void
  onManage(): void
}) {
  const panel = usePanel()
  useLayoutEffect(() => panel.current!.focus(), [panel])
  const some = tagsOn(messages, tags)
  return (
    <div className="menu" role="menu" aria-label="Tag" tabIndex={-1} ref={panel} onPointerEnter={onEnter}>
      <div className="menu-tags" role="group">
        {tags.map((t, i) => {
          const all = hasTag(messages, t)
          return (
            <button key={t.id} role="menuitemcheckbox" tabIndex={-1} aria-checked={all || (some.includes(t) ? 'mixed' : false)} onClick={() => onChoose(toggleTag(messages, t))}>
              <span className="tag-dot" style={{ background: t.color }} /><span className="tag-name">{t.name}</span>
              {some.includes(t) && <Icon name={all ? 'check' : 'mixed'} />}
              <small aria-hidden="true">{i < 9 && i + 1}</small>
            </button>
          )
        })}
      </div>
      {some.length > 0 && <button role="menuitem" tabIndex={-1} onClick={() => onChoose('untag')}>Remove all tags</button>}
      <button role="menuitem" tabIndex={-1} onClick={onManage}>Edit tags…</button>
    </div>
  )
}


function FolderMenu({ folders, onEnter, onChoose }: { folders: Folder[]; onEnter(): void; onChoose(id: number): void }) {
  const panel = usePanel()
  const [filter, setFilter] = useState('')
  const wanted = filter.trim().toLowerCase()
  const shown = wanted ? folders.filter((f) => f.selectable && folderName(f).toLowerCase().includes(wanted)) : folders
  return (
    <div className="menu" role="menu" aria-label="Move to folder" ref={panel} onPointerEnter={onEnter}>
      <input type="search" autoFocus placeholder="Find a folder" aria-label="Find a folder" value={filter}
        onChange={(e) => setFilter(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter' && wanted && shown[0]) onChoose(shown[0].id) }} />
      <div className="menu-folders" role="group">
        {shown.map((f) => (
          <button key={f.id} role="menuitem" tabIndex={-1} disabled={!f.selectable} title={f.path} onClick={() => onChoose(f.id)}
            style={{ paddingInlineStart: 10 + (wanted || isSpecial(f) ? 0 : f.depth * 16) }}>
            <Icon name={folderIcon(f)} /><span>{folderName(f)}</span>
          </button>
        ))}
        {shown.length === 0 && <p>{wanted ? 'No folder with this name.' : 'This account has no other folders.'}</p>}
      </div>
    </div>
  )
}
