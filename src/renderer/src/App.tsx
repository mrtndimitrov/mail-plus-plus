import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ComposeKind } from '../../shared/compose.ts'
import { trashFor } from '../../shared/trash.ts'
import { type Account, type DraftSummary, FIRST_MESSAGES, type MailState, type MessagePage, type MessageSummary, type View } from '../../shared/types.ts'
import { AccountSettings } from './AccountSettings.tsx'
import { AddAccount } from './AddAccount.tsx'
import { Contacts } from './Contacts.tsx'
import { Drafts } from './Drafts.tsx'
import { folderName } from './format.ts'
import { MessageList } from './MessageList.tsx'
import type { Action } from './MessageMenu.tsx'
import { Modal } from './Modal.tsx'
import { Reader } from './Reader.tsx'
import { recall, remember } from './remember.ts'
import { Rules } from './Rules.tsx'
import { Settings } from './Settings.tsx'
import { Sidebar } from './Sidebar.tsx'
import { Splitter } from './Splitter.tsx'
import { ImportForm } from './Transfer.tsx'
import { TagSettings, tagsOn } from './Tags.tsx'

const PAGE = 100
const SORT_KEY = 'newest-at-bottom'
const THREADS_KEY = 'group-replies'
const VIEW_KEY = 'last-view'

export function App() {
  const [state, setState] = useState<MailState | null>(null)
  // Remembers which question it answers, as the next answer takes a moment to arrive.
  const [page, setPage] = useState<MessagePage & { view: View; search: string; keyword: string | null; starred: boolean; unreadOnly: boolean; threads: boolean }>({ messages: [], more: false, view: 'inbox', search: '', keyword: null, starred: false, unreadOnly: false, threads: false })
  const [drafts, setDrafts] = useState<DraftSummary[]>([])
  const [threads, setThreads] = useState(() => recall(THREADS_KEY) !== '0')
  const [newestAtBottom, setNewestAtBottom] = useState<Record<string, boolean>>(() => JSON.parse(recall(SORT_KEY) ?? '{}'))
  const [view, setView] = useState<View>(() => Number(recall(VIEW_KEY)) || 'inbox')
  const [search, setSearch] = useState('')
  /** Of the tag to show, or null for all mail. */
  const [keyword, setKeyword] = useState<string | null>(null)
  /** Shows only important messages. */
  const [starred, setStarred] = useState(false)
  const [unreadOnly, setUnreadOnly] = useState(false)
  /** Messages opened while only unread ones are shown. They stay in the list, although they are read now. */
  const opened = useRef<number[]>([])
  const following = useRef<((gone: number[]) => number | null) | null>(null)
  const [limit, setLimit] = useState(FIRST_MESSAGES)
  const [selected, setSelected] = useState<number | null>(null)
  const [editing, setEditing] = useState<Account | 'new' | 'defaults' | 'tags' | 'contacts' | 'rules' | 'drafts' | 'import' | null>(null)
  const [syncingFolder, setSyncingFolder] = useState(false)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [reachedEnd, setReachedEnd] = useState(false)
  const [markingRead, setMarkingRead] = useState(false)
  /** Messages being deleted or moved, hidden while the server catches up. Ids are never used twice. */
  const [leaving, setLeaving] = useState<Set<number>>(new Set())
  const [confirming, setConfirming] = useState<{ messages: MessageSummary[]; permanent: number } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [revision, setRevision] = useState(0)
  // Stays on after the first account is added, until its name is confirmed.
  const [welcome, setWelcome] = useState(false)
  const currentView = useRef(view)

  useEffect(() => window.mail.onChange(() => setRevision((r) => r + 1)), [])

  useEffect(() => {
    let current = true
    void Promise.all([window.mail.state(), window.mail.messages({ view, search, keyword, starred, unread: unreadOnly, keep: opened.current, limit, threads }), window.mail.drafts()]).then(([state, page, drafts]) => {
      if (!current) return
      setState(state)
      if (state.accounts.length === 0) setWelcome(true)
      setDrafts(drafts)
      setPage({ ...page, view, search, keyword, starred, unreadOnly, threads })
    })
    return () => { current = false }
  }, [view, search, keyword, starred, unreadOnly, limit, threads, revision])

  const refresh = useCallback(async (target: View) => {
    if (target !== 'inbox') setSyncingFolder(true)
    try {
      await window.mail.sync(target)
    } catch (e) {
      if (currentView.current === target) setError((e as Error).message)
    } finally {
      if (currentView.current === target) setSyncingFolder(false)
    }
  }, [])

  const openView = useCallback((next: View) => {
    currentView.current = next
    remember(VIEW_KEY, String(next))
    setView(next)
    setSearch('')
    setKeyword(null)
    setStarred(false)
    setUnreadOnly(false)
    opened.current = []
    setLimit(FIRST_MESSAGES)
    setSelected(null)
    setReachedEnd(false)
    setLoadingOlder(false)
    setSyncingFolder(false)
    setError(null)
    if (next !== 'inbox') void refresh(next)
  }, [refresh])

  // The folder left open last time needs its new mail too.
  useEffect(() => { if (currentView.current !== 'inbox') void refresh(currentView.current) }, [refresh])

  // The open folder can disappear with its account or on the server.
  useEffect(() => {
    if (state && view !== 'inbox' && !state.folders.some((f) => f.id === view)) openView('inbox')
  }, [state, view, openView])

  useEffect(() => {
    if (state && keyword && !state.tags.some((t) => t.keyword === keyword)) setKeyword(null)
  }, [state, keyword])

  const loadOlder = async () => {
    if (!reachedEnd) {
      setLoadingOlder(true)
      try {
        const more = await window.mail.loadOlder(view)
        if (currentView.current !== view) return
        setReachedEnd(!more)
      } catch (e) {
        if (currentView.current !== view) return
        setError((e as Error).message)
        // Offline, there may still be cached messages to show.
        if (!page.more) return
      } finally {
        if (currentView.current === view) setLoadingOlder(false)
      }
    }
    setLimit((l) => l + PAGE)
  }

  const toggleSort = () => {
    const next = { ...newestAtBottom, [view]: !newestAtBottom[view] }
    setNewestAtBottom(next)
    remember(SORT_KEY, JSON.stringify(next))
  }

  const toggleThreads = () => {
    remember(THREADS_KEY, threads ? '0' : '1')
    setThreads(!threads)
  }

  const markAllRead = async () => {
    setMarkingRead(true)
    try {
      await window.mail.markAllRead(view)
    } catch (e) {
      setError((e as Error).message)
    }
    setMarkingRead(false)
  }

  const messages = useMemo(() => {
    const staying = page.messages.filter((m) => !leaving.has(m.id))
    // Your own answers are only listed beside the mail they belong to.
    const received = new Set(staying.filter((m) => !m.fromSent).map((m) => m.thread))
    return staying.filter((m) => !m.fromSent || received.has(m.thread))
  }, [page.messages, leaving])

  const select = (id: number | null) => {
    if (unreadOnly && id !== null) opened.current.push(id)
    setSelected(id)
  }

  /** Takes messages out of the list at once, and puts them back if `work` fails. Opens the next one in place of the open one. */
  const takeOut = async (ids: number[], work: () => Promise<void>) => {
    setLeaving((old) => new Set([...old, ...ids]))
    if (selected !== null && ids.includes(selected)) select(following.current?.(ids) ?? null)
    try {
      await work()
    } catch (e) {
      setError((e as Error).message)
      setLeaving((old) => new Set([...old].filter((id) => !ids.includes(id))))
    }
  }

  const remove = (messages: MessageSummary[], permanently: boolean) => {
    const ids = messages.map((m) => m.id)
    setConfirming(null)
    return takeOut(ids, () => window.mail.deleteMessages(ids, permanently))
  }

  const compose = (kind: ComposeKind, id?: number) => window.mail.compose(kind, id).catch((e: Error) => setError(e.message))

  // In the combined inbox, it is the account of the open message.
  const currentAccount = state?.folders.find((f) => f.id === view)?.accountId ?? page.messages.find((m) => m.id === selected)?.accountId ?? null
  useEffect(() => void window.mail.setCurrentAccount(currentAccount), [currentAccount])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || document.querySelector('dialog[open]')) return
      const kind = ({ n: 'new', r: event.shiftKey ? 'replyAll' : 'reply', l: 'forward' } as const)[event.key.toLowerCase()]
      if (!kind || (event.shiftKey && kind !== 'replyAll')) return
      event.preventDefault()
      if (kind === 'new') void compose(kind)
      else if (selected !== null) void compose(kind, selected)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [selected])

  const act = async (action: Action, messages: MessageSummary[]) => {
    if (typeof action === 'object' && 'compose' in action) return compose(action.compose, messages[0]!.id)
    if (action === 'delete') {
      const permanent = messages.filter((m) => !trashFor(state!.folders, m.folderId)).length
      return permanent > 0 ? setConfirming({ messages, permanent }) : remove(messages, false)
    }
    if (typeof action === 'object' && 'moveTo' in action) {
      // Those already in that folder stay in the list.
      const ids = messages.filter((m) => m.folderId !== action.moveTo).map((m) => m.id)
      return takeOut(ids, () => window.mail.moveMessages(ids, action.moveTo))
    }
    const ids = messages.map((m) => m.id)
    try {
      if (typeof action === 'object') await window.mail.setTag(ids, action.tag, action.on)
      else if (action === 'untag') await Promise.all(tagsOn(messages, state!.tags).map((t) => window.mail.setTag(ids, t.id, false)))
      else if (action === 'read' || action === 'unread') await window.mail.setSeen(ids, action === 'read')
      else await window.mail.setFlagged(ids, action === 'important')
    } catch (e) {
      setError((e as Error).message)
    }
  }

  if (!state) return null
  if (welcome || state.accounts.length === 0) {
    const start = () => { setEditing(null); setWelcome(false); openView('inbox') }
    return (
      <main className="welcome">
        <AddAccount onDone={start} onImport={() => setEditing('import')} />
        {editing === 'import' && (
          <Modal onClose={() => (state.accounts.length > 0 ? start() : setEditing(null))}>
            <ImportForm onImported={() => {}} onClose={() => (state.accounts.length > 0 ? start() : setEditing(null))} />
          </Modal>
        )}
      </main>
    )
  }

  const folder = state.folders.find((f) => f.id === view)
  const unreadIn = (counted: boolean) => state.folders
    .filter((f) => (view === 'inbox' ? f.specialUse === '\\Inbox' && state.accounts.some((a) => a.id === f.accountId && a.countUnread === counted) : counted && f.id === view))
    .reduce((n, f) => n + f.unread, 0)
  const busy = syncingFolder || (view === 'inbox' && Object.values(state.status).some((s) => s.syncing))

  return (
    <div className="app">
      <Sidebar state={state} view={view} onView={openView} onAdd={() => setEditing('new')} onEdit={setEditing} onSettings={() => setEditing('defaults')} onTags={() => setEditing('tags')} onCompose={() => compose('new')} onContacts={() => setEditing('contacts')} onRules={() => setEditing('rules')}
        drafts={drafts.length} onDrafts={() => setEditing('drafts')} onOrder={(ids) => window.mail.orderAccounts(ids).catch((e: Error) => setError(e.message))} />
      <Splitter label="Width of the folder panel" variable="--sidebar-width" min={180} readerMin={320} />
      <MessageList title={folder ? folderName(folder) : 'All inboxes'} messages={messages} view={page.view} onAction={act} accounts={state.accounts} folders={state.folders}
        tags={state.tags} tag={state.tags.find((t) => t.keyword === keyword)} onTag={setKeyword} onManageTags={() => setEditing('tags')}
        listKey={`${page.view} ${page.threads} ${page.keyword} ${page.starred} ${page.unreadOnly} ${page.search}`} threads={threads} onToggleThreads={toggleThreads}
        grouped={page.threads && !page.search.trim() && !page.keyword && !page.starred && !page.unreadOnly} starred={starred} onToggleStarred={() => setStarred(!starred)}
        unreadOnly={unreadOnly} onToggleUnread={() => { opened.current = []; setUnreadOnly(!unreadOnly) }} newestAtBottom={!!newestAtBottom[page.view]} onToggleSort={toggleSort}
        selected={selected} search={search} busy={busy} unread={unreadIn(true)} uncounted={unreadIn(false)} markingRead={markingRead} onMarkAllRead={markAllRead} loadingOlder={loadingOlder}
        canLoadOlder={page.more || (!reachedEnd && !folder?.local && (page.messages.length > 0 || search !== '' || keyword !== null || starred || unreadOnly))}
        onSearch={setSearch} following={following} onSelect={select} onRefresh={() => { setError(null); void refresh(view) }} onOlder={loadOlder} />
      <Splitter label="Width of the message list" variable="--list-width" min={240} readerMin={320} />
      <main className="reader">
        {selected === null
          ? <p className="reader-note">Select a message to read it.</p>
          : <Reader key={selected} id={selected} accounts={state.accounts} folders={state.folders} tags={state.tags} revision={revision} onCompose={(kind) => compose(kind, selected)} onAction={(action, message) => act(action, [message])} onGone={() => setSelected(null)} onError={setError} onSettings={() => setEditing('defaults')}
              seen={messages.find((m) => m.id === selected)?.seen} />}
      </main>
      {error && (
        <div className="toast" role="alert">
          <span>{error}</span><button onClick={() => setError(null)}>Dismiss</button>
        </div>
      )}
      {confirming && (
        <Modal onClose={() => setConfirming(null)}>
          <DeleteForm local={confirming.messages.every((m) => state.folders.find((f) => f.id === m.folderId)?.local)} total={confirming.messages.length} permanent={confirming.permanent}
            onDelete={() => remove(confirming.messages, true)} onCancel={() => setConfirming(null)} />
        </Modal>
      )}
      {editing && (
        <Modal onClose={() => setEditing(null)}>
          {editing === 'new' || editing === 'import'
            ? <AddAccount onDone={() => setEditing(null)} onCancel={() => setEditing(null)} />
            : editing === 'defaults'
              ? <Settings defaults={state.defaults} accounts={state.accounts} onClose={() => setEditing(null)} />
              : editing === 'tags'
                ? <TagSettings tags={state.tags} onClose={() => setEditing(null)} />
              : editing === 'drafts'
                ? <Drafts drafts={drafts} accounts={state.accounts} onClose={() => setEditing(null)} />
              : editing === 'rules'
                ? <Rules accounts={state.accounts} folders={state.folders} tags={state.tags} problems={state.ruleProblems} current={currentAccount} onClose={() => setEditing(null)} />
              : editing === 'contacts'
                ? <Contacts accounts={state.accounts} current={currentAccount} onClose={() => setEditing(null)} />
              : <AccountSettings account={editing} localMail={state.folders.some((f) => f.accountId === editing.id && f.local)} defaults={state.defaults} onClose={() => setEditing(null)} />}
        </Modal>
      )}
    </div>
  )
}

function DeleteForm({ local, total, permanent, onDelete, onCancel }: { local: boolean; total: number; permanent: number; onDelete(): void; onCancel(): void }) {
  return (
    <div className="account-form">
      <h2>{permanent === 1 ? 'Delete 1 message permanently?' : `Delete ${permanent} messages permanently?`}</h2>
      <p>
        {local
          ? 'The app has no other copy, on this computer or on the mail server.'
          : `${permanent === 1 ? 'It' : 'They'} will be removed from the mail server too, and can't be brought back.`}
        {total > permanent && ` The other ${total - permanent} you selected will move to Trash.`}
      </p>
      <footer className="end">
        <button autoFocus onClick={onCancel}>Cancel</button>
        <button className="danger" onClick={onDelete}>Delete permanently</button>
      </footer>
    </div>
  )
}
