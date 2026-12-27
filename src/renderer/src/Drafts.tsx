import { useState } from 'react'
import type { Account, DraftSummary } from '../../shared/types.ts'
import { shortDate } from './format.ts'
import { Icon } from './Icon.tsx'

/** Drafts that are not on a mail server. */
export function Drafts({ drafts, accounts, onClose }: { drafts: DraftSummary[]; accounts: Account[]; onClose(): void }) {
  const [deleting, setDeleting] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const attempt = (work: Promise<void>, then: () => void) => work.then(then, (e: Error) => setError(e.message))

  return (
    <div className="account-form contacts">
      <h2>Local drafts</h2>
      <p className="step-note">These are only on this computer: the account has no Drafts folder, the server couldn’t be reached, or the app closed while you were writing.</p>
      <ul className="contact-rows draft-rows" aria-label="Drafts">
        {drafts.map((d) => (
          <li key={d.id}>
            {deleting === d.id ? (
              <>
                <span className="draft-question">Delete this draft for good?</span>
                <button autoFocus onClick={() => setDeleting(null)}>Keep</button>
                <button className="danger" onClick={() => attempt(window.mail.discardDraft(d.id), () => setDeleting(null))}>Delete</button>
              </>
            ) : (
              <>
                <button className="contact" title="Continue writing" onClick={() => attempt(window.mail.continueDraft(d.id), onClose)}>
                  <span>{d.subject || '(no subject)'}</span>
                  <small>{shortDate(d.date)}, {d.to ? `to ${d.to}` : 'no recipient yet'}, from {accounts.find((a) => a.id === d.accountId)?.email}</small>
                </button>
                <button className="icon-button" aria-label={`Delete ${d.subject || 'draft'}`} title="Delete" onClick={() => setDeleting(d.id)}><Icon name="trash" /></button>
              </>
            )}
          </li>
        ))}
      </ul>
      {drafts.length === 0 && <p className="step-note">No drafts here.</p>}
      {error && <p className="form-error" role="alert">{error}</p>}
      <footer className="end"><button onClick={onClose}>Close</button></footer>
    </div>
  )
}
