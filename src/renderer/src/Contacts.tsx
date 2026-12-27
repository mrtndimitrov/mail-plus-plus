import { type FormEvent, useCallback, useEffect, useState } from 'react'
import { findContacts } from '../../shared/compose.ts'
import type { Account, Address, Contact } from '../../shared/types.ts'
import { Icon } from './Icon.tsx'

const SHOWN = 100

/** Each account's own list of people. */
export function Contacts({ accounts, current, onClose }: { accounts: Account[]; current: number | null; onClose(): void }) {
  const [accountId, setAccountId] = useState(current ?? accounts[0]!.id)
  const [contacts, setContacts] = useState<Contact[] | null>(null)
  const [search, setSearch] = useState('')
  /** The contact being changed, or an empty one for a new contact. */
  const [editing, setEditing] = useState<{ before: string | null; name: string; address: string; shared: boolean } | null>(null)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(() => {
    let wanted = true
    void window.mail.contacts(accountId).then((list) => { if (wanted) setContacts(list) })
    return () => { wanted = false }
  }, [accountId])
  useEffect(load, [load])

  const attempt = async (work: () => Promise<void>) => {
    setError(null)
    try {
      await work()
      load()
    } catch (e) {
      setError((e as Error).message)
    }
  }
  const save = (event: FormEvent) => {
    event.preventDefault()
    const { before, name, address } = editing!
    void attempt(async () => {
      await window.mail.saveContact(accountId, { name, address }, before)
      setEditing(null)
    })
  }
  const write = ({ name, address }: Address) => attempt(async () => {
    await window.mail.compose('new', undefined, { accountId, contact: { name, address } })
    onClose()
  })

  const found = findContacts(contacts ?? [], search)
  if (editing) {
    return (
      <form className="account-form" onSubmit={save}>
        <h2>{editing.before === null ? 'Add contact' : 'Edit contact'}</h2>
        <fieldset>
          <label>Name<input autoFocus value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })} /></label>
          <label>Email address<input type="email" required value={editing.address} onChange={(e) => setEditing({ ...editing, address: e.target.value })} /></label>
        </fieldset>
        {editing.shared && <p className="step-note">This contact is in all accounts, so it changes in all of them.</p>}
        {error && <p className="form-error" role="alert">{error}</p>}
        <footer className="end">
          <button type="button" onClick={() => { setEditing(null); setError(null) }}>Cancel</button>
          <button type="submit" className="primary">Save contact</button>
        </footer>
      </form>
    )
  }
  return (
    <div className="account-form contacts">
      <h2>Contacts</h2>
      <p className="step-note">People you write to and who write to you are added by themselves. Each account has its own list. Use the globe to show someone in all accounts.</p>
      <div className="contacts-find">
        <select aria-label="Account" value={accountId} onChange={(e) => { setContacts(null); setAccountId(Number(e.target.value)) }}>
          {accounts.map((a) => <option key={a.id} value={a.id}>{a.name === a.email ? a.email : `${a.name} <${a.email}>`}</option>)}
        </select>
        <input type="search" autoFocus placeholder="Find a contact" aria-label="Find a contact" value={search} onChange={(e) => setSearch(e.target.value)} />
      </div>
      <ul className="contact-rows" aria-label="Contacts">
        {found.slice(0, SHOWN).map((c) => (
          <li key={c.address}>
            <button className="contact" title={`Write to ${c.address}`} onClick={() => write(c)}>
              <span>{c.name || c.address}</span>{c.name && <small>{c.address}</small>}
            </button>
            <button className="icon-button" aria-label={`Show ${c.address} in all accounts`} aria-pressed={c.shared}
              title={c.shared ? 'In all accounts. Click to keep it in this account only.' : 'Show in all accounts'}
              onClick={() => attempt(() => window.mail.shareContact(accountId, c.address, !c.shared))}><Icon name="globe" /></button>
            <button className="icon-button" aria-label={`Edit ${c.address}`} title="Edit" onClick={() => setEditing({ before: c.address, name: c.name, address: c.address, shared: c.shared })}><Icon name="pencil" /></button>
            <button className="icon-button" aria-label={`Remove ${c.address}`} title={c.shared ? 'Remove from all accounts' : 'Remove'} onClick={() => attempt(() => window.mail.removeContact(accountId, c.address))}><Icon name="trash" /></button>
          </li>
        ))}
      </ul>
      {contacts && found.length === 0 && <p className="step-note">{search ? 'No contact matches.' : 'No contacts yet.'}</p>}
      {found.length > SHOWN && <p className="step-note">Showing {SHOWN} of {found.length}. Search to find the others.</p>}
      {error && <p className="form-error" role="alert">{error}</p>}
      <footer>
        <button type="button" className="link" onClick={() => setEditing({ before: null, name: '', address: '', shared: false })}>Add contact</button>
        <span role="status" />
        <button type="button" onClick={onClose}>Close</button>
      </footer>
    </div>
  )
}
