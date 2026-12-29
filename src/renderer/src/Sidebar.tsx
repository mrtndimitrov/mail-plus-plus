import { type KeyboardEvent, useEffect, useState } from 'react'
import type { Account, Folder, MailState, View } from '../../shared/types.ts'
import { folderName, isSpecial, isVisible } from './format.ts'
import { folderIcon, Icon, type IconName } from './Icon.tsx'
import { recall, remember } from './remember.ts'
import { useReorder } from './reorder.ts'
import { Stamp } from './Stamp.tsx'

interface Props {
  state: MailState
  view: View
  onView(view: View): void
  onAdd(): void
  onEdit(account: Account): void
  onSettings(): void
  onTags(): void
  onCompose(): void
  onContacts(): void
  onRules(): void
  /** How many drafts are only on this computer. */
  drafts: number
  onDrafts(): void
  /** Gets the accounts in their new order. */
  onOrder(ids: number[]): void
}

export function Sidebar({ state, view, onView, onAdd, onEdit, onSettings, onTags, onCompose, onContacts, onRules, drafts, onDrafts, onOrder }: Props) {
  const order = state.accounts.map((a) => a.id)
  const reorder = useReorder(order, onOrder, (id) => `[data-account="${id}"] .account-name`)
  const inboxUnread = state.folders.filter((f) => f.specialUse === '\\Inbox' && state.accounts.some((a) => a.id === f.accountId && a.countUnread)).reduce((n, f) => n + f.unread, 0)
  const [menuOpen, toggleMenu] = useRemembered('menu-open')
  const menu: [IconName, string, () => void][] = [
    ['plus', 'Add account', onAdd],
    ['contacts', 'Contacts', onContacts],
    ['rules', 'Rules', onRules],
    ['tag', 'Tags', onTags],
    ['settings', 'Settings', onSettings],
  ]
  // The folder left open last time can be far down the list.
  useEffect(() => {
    // Returns a promise, which must not become the effect's clean-up.
    void document.querySelector('.folders [aria-current]')?.scrollIntoView({ block: 'nearest' })
  }, [])
  return (
    <nav className="sidebar" aria-label="Accounts and folders">
      <button className="new-message" title="Ctrl+N" onClick={onCompose}><Icon name="pencil" />New message</button>
      <div className="folders">
        <FolderButton icon="inbox" name="All inboxes" unread={inboxUnread} depth={0}
          active={view === 'inbox'} onClick={() => onView('inbox')} />
        {drafts > 0 && (
          <button className="folder" onClick={onDrafts}>
            <Icon name="drafts" /><span className="folder-name">Local drafts</span><span className="count">{drafts}</span>
          </button>
        )}
        {state.accounts.map((account) => (
          <section key={account.id} data-account={account.id} {...reorder.item(account.id)} className={`account${reorder.dropClass(account.id)}`}>
            <AccountSection account={account} state={state} view={view} onView={onView} onEdit={onEdit}
              movable={order.length > 1} onKeyDown={reorder.onKeyDown(account.id)} drag={reorder.drag(account.id)} />
          </section>
        ))}
      </div>
      {state.update && (
        <p className="update" role="status">
          <span>Mail++ {state.update} is available.</span>
          <button onClick={() => void window.mail.getUpdate()}>Get it</button>
          <button title="Don't show this version again" onClick={() => void window.mail.skipUpdate(state.update!)}>Skip</button>
        </p>
      )}
      <footer className={menuOpen ? undefined : 'compact'}>
        {menu.map(([icon, name, open]) => (
          <button key={name} aria-label={name} title={menuOpen ? undefined : name} onClick={open}>
            <Icon name={icon} />{menuOpen && name}
          </button>
        ))}
        <button className="menu-toggle" aria-label="Full menu" aria-expanded={menuOpen} title={menuOpen ? undefined : 'Show names'} onClick={toggleMenu}>
          <Icon name="chevron" />{menuOpen && 'Show only icons'}
        </button>
      </footer>
    </nav>
  )
}

function AccountSection({ account, state, view, onView, onEdit, movable, onKeyDown, drag }: Pick<Props, 'state' | 'view' | 'onView' | 'onEdit'> & {
  account: Account
  movable: boolean
  onKeyDown(event: KeyboardEvent): void
  drag: ReturnType<ReturnType<typeof useReorder>['drag']>
}) {
  const [collapsed, toggle] = useRemembered(`collapsed:${account.id}`)
  const [foldersCollapsed, toggleFolders] = useRemembered(`folders-collapsed:${account.id}`)
  const status = state.status[account.id]
  const folders = state.folders.filter((f) => f.accountId === account.id && isVisible(f, state.folders))
  const inbox = folders.filter((f) => f.specialUse === '\\Inbox')
  const others = folders.filter((f) => f.specialUse !== '\\Inbox')
  // The open folder stays listed, so the sidebar always shows where you are.
  const listed = foldersCollapsed ? others.filter((f) => f.id === view) : others
  const hiddenUnread = others.filter((f) => !listed.includes(f) && !isSpecial(f)).reduce((n, f) => n + f.unread, 0)

  const row = (f: Folder) => (
    <FolderButton key={f.id} icon={folderIcon(f)} name={folderName(f)} unread={f.unread}
      depth={isSpecial(f) ? 0 : f.depth} active={view === f.id} disabled={!f.selectable} onClick={() => onView(f.id)}
      title={f.local ? 'Mail sent from this app. It is kept only on this computer, not on the mail server.' : undefined} />
  )

  return (
    <>
      <header {...drag}>
        <button className="account-name" aria-expanded={!collapsed} onClick={toggle} onKeyDown={onKeyDown}
          title={movable ? 'Drag to reorder, or press Alt+Up or Alt+Down' : undefined}>
          <Stamp account={account} />
          <span className="account-label">
            <strong>{account.name}</strong>
            {account.name !== account.email && <span>{account.email}</span>}
          </span>
        </button>
        {status?.syncing && <span className="spinning" role="status" aria-label="Checking for mail"><Icon name="refresh" /></span>}
        <button className="icon-button" aria-label={`Settings for ${account.email}`} title="Account settings" onClick={() => onEdit(account)}>
          <Icon name="settings" />
        </button>
      </header>
      {status?.error && <p className="account-error"><Icon name="warning" />{status.error}</p>}
      {state.ruleProblems[account.id] && <p className="account-error"><Icon name="warning" />Rules are waiting: {state.ruleProblems[account.id]}</p>}
      {!collapsed && (
        <>
          {inbox.map(row)}
          {inbox.length > 0 && others.length > 0 && (
            <button className="folder folders-toggle" aria-expanded={!foldersCollapsed} onClick={toggleFolders}>
              <Icon name="chevron" />
              <span className="folder-name">Folders</span>
              {hiddenUnread > 0 && <span className="count" aria-label={`${hiddenUnread} unread`}>{hiddenUnread}</span>}
            </button>
          )}
          {(inbox.length > 0 ? listed : others).map(row)}
        </>
      )}
    </>
  )
}

/** An on/off choice that is kept between launches. */
function useRemembered(key: string): [boolean, () => void] {
  const [on, setOn] = useState(() => recall(key) === '1')
  return [on, () => {
    remember(key, on ? '0' : '1')
    setOn(!on)
  }]
}

interface FolderButtonProps {
  icon: IconName
  name: string
  unread: number
  depth: number
  active: boolean
  disabled?: boolean
  title?: string
  onClick(): void
}

function FolderButton({ icon, name, unread, depth, active, disabled, title, onClick }: FolderButtonProps) {
  return (
    <button className="folder" aria-current={active || undefined} disabled={disabled} title={title} onClick={onClick}
      style={{ paddingInlineStart: 12 + depth * 16 }}>
      <Icon name={icon} />
      <span className="folder-name">{name}</span>
      {unread > 0 && <span className="count" aria-label={`${unread} unread`}>{unread}</span>}
    </button>
  )
}
