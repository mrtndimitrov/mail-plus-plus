import { type FormEvent, type ReactNode, useState } from 'react'
import { PROVIDER_NAMES, providerOf } from '../../shared/providers.ts'
import type { Account, Discovery } from '../../shared/types.ts'
import { ServerFields } from './ServerFields.tsx'

interface Props {
  onDone(): void
  /** Absent on first run, when there is nothing to go back to. */
  onCancel?(): void
  /** Offered on first run, to someone who set the app up elsewhere. */
  onImport?(): void
}

/** What to know about a provider before typing a password. */
function passwordHint(host: string): string | null {
  if (/(gmail|googlemail)\.com$/i.test(host)) return 'Gmail needs an app password. Create one in your Google Account under Security.'
  if (/yahoo\.|aol\.com$/i.test(host)) return 'Yahoo and AOL need an app password. Create one in your account’s security settings.'
  if (/(mail\.me|icloud)\.com$/i.test(host)) return 'iCloud needs an app-specific password. Create one at account.apple.com.'
  return null
}

/** Adds an account in three steps: address, password, then the name found in the mailbox. */
export function AddAccount({ onDone, onCancel, onImport }: Props) {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [server, setServer] = useState<Discovery | null>(null)
  const [account, setAccount] = useState<Account | null>(null)
  const [usePassword, setUsePassword] = useState(false)
  const [name, setName] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const run = (label: string, work: () => Promise<void>) => async (event: FormEvent) => {
    event.preventDefault()
    setBusy(label)
    setError(null)
    try {
      await work()
    } catch (e) {
      setError((e as Error).message)
    }
    setBusy(null)
  }

  const findServer = run('Finding your mail server…', async () => setServer(await window.mail.discover(email)))

  const signIn = run('Signing in…', async () => {
    const { protocol, host, port, security, username } = server!
    connected(await window.mail.addAccount({ protocol, host, port, security, username, email, password, name: '' }))
  })

  const signInInBrowser = run('Continue in your browser…', async () => connected(await window.mail.signInWith(server!.signInWith!, email.trim())))

  const connected = (added: Account) => {
    setName(added.name)
    setAccount(added)
  }

  const back = () => {
    setServer(null)
    setUsePassword(false)
    setError(null)
  }

  const saveName = run('Saving…', async () => {
    await window.mail.setPreferences(account!.id, { name })
    onDone()
  })

  if (account) {
    return (
      <Step title="What should we call this account?" busy={busy} error={error} action="Save name" onSubmit={saveName}>
        <p className="step-note">{account.email} is connected and your mail is downloading.</p>
        <label>Name
          <input autoFocus required value={name} onChange={(e) => setName(e.target.value)} onFocus={(e) => e.target.select()} />
        </label>
      </Step>
    )
  }

  if (server?.signInWith && !usePassword) {
    const provider = PROVIDER_NAMES[server.signInWith]
    return (
      <Step title={`Sign in to ${email.trim()}`} busy={busy} error={error} action={`Sign in with ${provider}`}
        onSubmit={signInInBrowser} onBack={back} onStop={() => void window.mail.cancelSignIn()}>
        <p className="step-note">{provider} opens in your browser. Sign in there and allow access to your mail, then come back here.</p>
        {server.signInWith === 'microsoft' ? (
          <p className="step-note">For Outlook.com, Hotmail, Live and MSN addresses, first open Outlook.com in your browser and allow IMAP under <strong>Settings &gt; Mail &gt; Forwarding and IMAP</strong>. It is off until you do.</p>
        ) : (
          <button type="button" className="link" onClick={() => { setUsePassword(true); setError(null) }}>Use an app password instead</button>
        )}
      </Step>
    )
  }

  if (server) {
    const hint = passwordHint(server.host)
    return (
      <Step title={`Sign in to ${email.trim()}`} busy={busy} error={error} action="Sign in" onSubmit={signIn}
        onBack={back}>
        {providerOf(server.host) === 'microsoft' && (
          <p className="form-warning">This address is hosted by Microsoft, which only accepts browser sign-in. This copy of the app isn’t set up for it, so signing in will most likely fail.</p>
        )}
        <label>Password
          <input type="password" autoFocus required value={password} onChange={(e) => setPassword(e.target.value)} />
          {hint && <small>{hint}</small>}
        </label>
        {server.protocol === 'pop3' && (
          <p className="step-note">This account uses POP3, so you will see its inbox but no other folders from the server. Mail you send from this app is kept on this computer.</p>
        )}
        <details open={!server.found}>
          <summary>{server.found ? `Server found: ${server.host}` : 'Check the server settings'}</summary>
          {!server.found && <p className="step-note">No mail server answered for this address. These settings are a guess; your provider can give you the right ones.</p>}
          <ServerFields value={server} onChange={(change) => setServer({ ...server, ...change })} />
        </details>
      </Step>
    )
  }

  return (
    <Step title="Add a mail account" busy={busy} error={error} action="Continue" onSubmit={findServer} onCancel={onCancel}>
      <label>Email address
        <input type="email" autoFocus required value={email} onChange={(e) => setEmail(e.target.value)} />
      </label>
      {onImport && <button type="button" className="link" onClick={onImport}>Import settings from another computer</button>}
    </Step>
  )
}

interface StepProps {
  title: string
  busy: string | null
  error: string | null
  action: string
  children: ReactNode
  onSubmit(event: FormEvent): void
  onBack?(): void
  /** Offered while busy, for work that waits on the person. */
  onStop?(): void
  onCancel?(): void
}

function Step({ title, busy, error, action, children, onSubmit, onBack, onStop, onCancel }: StepProps) {
  return (
    // Keyed by its action so each step mounts fresh and focuses its first field.
    <form key={action} className="account-form" onSubmit={onSubmit}>
      <h2>{title}</h2>
      <fieldset disabled={!!busy}>{children}</fieldset>
      {error && <p className="form-error" role="alert">{error}</p>}
      <footer>
        <span role="status">{busy}</span>
        {busy && onStop
          ? <button type="button" onClick={onStop}>Stop waiting</button>
          : onBack && <button type="button" disabled={!!busy} onClick={onBack}>Back</button>}
        {onCancel && <button type="button" onClick={onCancel}>Cancel</button>}
        <button type="submit" className="primary" disabled={!!busy}>{action}</button>
      </footer>
    </form>
  )
}
