import { type FormEvent, useState } from 'react'
import { PROVIDER_NAMES } from '../../shared/providers.ts'
import { AI_METHODS, type Account, type AccountInput, type Defaults, type OutgoingServer, type Security, type AiChoice, MAX_CHECK_SECONDS, MIN_CHECK_SECONDS } from '../../shared/types.ts'
import { METHOD_NAMES, ServiceFields, useAi } from './AiSettings.tsx'
import { OutgoingFields, ServerFields } from './ServerFields.tsx'

export function AccountSettings({ account, localMail, defaults, onClose }: { account: Account; /** It has mail that is only on this computer. */ localMail: boolean; defaults: Defaults; onClose(): void }) {
  const [form, setForm] = useState<AccountInput>({
    name: account.name, email: account.email, password: '',
    protocol: account.protocol, host: account.host, port: account.port, security: account.security, username: account.username
  })
  const [showImages, setShowImages] = useState(account.own.showImages)
  const [showImagesInJunk, setShowImagesInJunk] = useState(account.own.showImagesInJunk)
  const [checkSeconds, setCheckSeconds] = useState(String(account.own.checkSeconds ?? ''))
  const [method, setMethod] = useState(account.own.ai)
  const [countUnread, setCountUnread] = useState(account.countUnread)
  const ai = useAi()
  const ownService = method === 'off' ? null : method
  const [outgoing, setOutgoing] = useState<OutgoingServer>(account.outgoing ?? { host: '', port: 465, security: 'tls' as Security })
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [confirming, setConfirming] = useState(false)

  const provider = account.auth === 'password' ? null : account.auth
  const [waiting, setWaiting] = useState(false)

  const set = (change: Partial<AccountInput>) => setForm((f) => ({ ...f, ...change }))

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    const { name, password, ...server } = form
    const signIn = !provider && (password !== '' || (Object.keys(server) as (keyof typeof server)[]).some((key) => server[key] !== account[key]))
    await run(signIn ? 'Signing in…' : 'Saving…', async () => {
      if (signIn) await window.mail.updateAccount(account.id, form)
      if (ownService && ai.change) await window.mail.setAi(ai.change)
      await window.mail.setPreferences(account.id, { name, countUnread, showImages, showImagesInJunk, checkSeconds: checkSeconds === '' ? null : Number(checkSeconds), ai: method, outgoing: outgoing.host.trim() ? outgoing : null })
    })
  }

  const run = async (label: string, work: () => Promise<unknown>) => {
    setBusy(label)
    setError(null)
    try {
      await work()
      onClose()
    } catch (e) {
      setError((e as Error).message)
      setBusy(null)
    }
  }

  const signInAgain = async () => {
    setWaiting(true)
    await run('Continue in your browser…', () => window.mail.signInWith(provider!, account.email, account.id))
    setWaiting(false)
  }

  const remove = async () => {
    await window.mail.removeAccount(account.id)
    onClose()
  }

  return (
    <form className="account-form wide" onSubmit={submit}>
      <h2>Account settings</h2>
      <fieldset disabled={!!busy}>
        <label>Name
          <input autoFocus required value={form.name} onChange={(e) => set({ name: e.target.value })} />
        </label>
        <label>Seconds between checks for new mail
          <input type="number" min={MIN_CHECK_SECONDS} max={MAX_CHECK_SECONDS} value={checkSeconds}
            placeholder={`Default (${defaults.checkSeconds})`} onChange={(e) => setCheckSeconds(e.target.value)} />
          <small>
            Leave empty to use the default.
            {account.protocol === 'imap' && ' New mail in the inbox usually shows up right away, without waiting for a check.'}
          </small>
        </label>
        <ImageChoice label="Images in messages" value={showImages} standard={defaults.showImages} onChange={setShowImages} />
        {account.protocol === 'imap' && (
          <ImageChoice label="Images in the Junk folder" value={showImagesInJunk} standard={defaults.showImagesInJunk} onChange={setShowImagesInJunk} />
        )}
        <label className="check">
          <input type="checkbox" checked={countUnread} onChange={(e) => setCountUnread(e.target.checked)} />
          <span>Count unread mail in the total<small>The number beside All inboxes and on the app's icon. The account's own inbox always shows its count.</small></span>
        </label>
        <label>AI service
          <select value={method ?? ''} onChange={(e) => setMethod((e.target.value || null) as AiChoice | null)}>
            <option value="">Default ({METHOD_NAMES[defaults.ai]})</option>
            {[...AI_METHODS, 'off' as const].map((m) => <option key={m} value={m}>{METHOD_NAMES[m]}</option>)}
          </select>
          {ownService && <small>The settings below are shared by all accounts that use {METHOD_NAMES[ownService]}.</small>}
        </label>
        {ownService && <ServiceFields method={ownService} open={ownService !== account.own.ai} ai={ai} />}
        {provider ? (
          <div className="google-account">
            <p className="step-note">{account.email} uses {PROVIDER_NAMES[provider]} sign-in.</p>
            <button type="button" onClick={signInAgain}>Sign in again</button>
          </div>
        ) : <>
        <label>Email address
          <input type="email" required value={form.email} onChange={(e) => set({ email: e.target.value })} />
        </label>
        <label>Password
          <input type="password" value={form.password} placeholder="Unchanged" onChange={(e) => set({ password: e.target.value })} />
        </label>
        <ServerFields value={form} onChange={set} />
        </>}
        <OutgoingFields value={outgoing} onChange={(change) => setOutgoing({ ...outgoing, ...change })} />
      </fieldset>
      {error && <p className="form-error" role="alert">{error}</p>}
      {confirming ? (
        <div className="confirm" role="alert">
          <p>Remove {account.email} from this computer? {localMail ? 'Your mail on the server stays there, but the sent mail that is kept only on this computer will be deleted.' : 'Your mail stays on the server.'}</p>
          <button type="button" className="danger" onClick={remove}>Remove account</button>
          <button type="button" onClick={() => setConfirming(false)}>Keep account</button>
        </div>
      ) : (
        <footer>
          <button type="button" className="link danger-link" disabled={!!busy} onClick={() => setConfirming(true)}>Remove account</button>
          <span role="status">{busy}</span>
          {waiting
            ? <button type="button" onClick={() => void window.mail.cancelSignIn()}>Stop waiting</button>
            : <button type="button" onClick={onClose}>Cancel</button>}
          <button type="submit" className="primary" disabled={!!busy}>Save changes</button>
        </footer>
      )}
    </form>
  )
}

interface ImageChoiceProps {
  label: string
  /** Null follows the default. */
  value: boolean | null
  standard: boolean
  onChange(value: boolean | null): void
}

function ImageChoice({ label, value, standard, onChange }: ImageChoiceProps) {
  return (
    <label>{label}
      <select value={String(value)} onChange={(e) => onChange(e.target.value === 'null' ? null : e.target.value === 'true')}>
        <option value="null">Default ({standard ? 'show' : 'block'})</option>
        <option value="true">Show</option>
        <option value="false">Block</option>
      </select>
    </label>
  )
}
