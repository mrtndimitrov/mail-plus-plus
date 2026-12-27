import { type FormEvent, useState } from 'react'
import { type ImportResult, MIN_PASSWORD } from '../../shared/types.ts'

/** Saves everything that is set up here to a file for another computer. */
export function ExportForm({ onClose }: { onClose(): void }) {
  const [password, setPassword] = useState('')
  const [again, setAgain] = useState('')
  const [busy, setBusy] = useState(false)
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (password !== again) return setError('The two passwords are different.')
    setBusy(true)
    setError(null)
    try {
      setSaved(await window.mail.exportSettings(password))
    } catch (e) {
      setError((e as Error).message)
    }
    setBusy(false)
  }

  if (saved) {
    return (
      <div className="account-form">
        <h2>Your settings are exported</h2>
        <p>Take the file to the other computer and choose Import settings there. Delete it when you no longer need it: with the password, it opens your mail accounts.</p>
        <footer className="end"><button autoFocus className="primary" onClick={onClose}>Done</button></footer>
      </div>
    )
  }
  return (
    <form className="account-form" onSubmit={submit}>
      <h2>Export settings</h2>
      <p className="step-note">The file holds your accounts with their passwords, saved settings, AI keys, tags, rules and contacts. It is encrypted, and only opens with the password you choose here. Your mail and drafts are not in it.</p>
      <fieldset disabled={busy}>
        <label>Password for the file
          <input type="password" autoFocus required minLength={MIN_PASSWORD} value={password} onChange={(e) => setPassword(e.target.value)} />
          <small>At least {MIN_PASSWORD} characters. If you forget it, the file can't be opened.</small>
        </label>
        <label>Password again
          <input type="password" required value={again} onChange={(e) => setAgain(e.target.value)} />
        </label>
      </fieldset>
      {error && <p className="form-error" role="alert">{error}</p>}
      <footer className="end">
        <button type="button" onClick={onClose}>Cancel</button>
        <button type="submit" className="primary" disabled={busy}>{busy ? 'Exporting…' : 'Export'}</button>
      </footer>
    </form>
  )
}

/** Takes over what another computer exported. */
export function ImportForm({ onImported, onClose }: { onImported(): void; onClose(): void }) {
  const [file, setFile] = useState<string | null>(null)
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<ImportResult | null>(null)
  const [error, setError] = useState<string | null>(null)

  const choose = async () => {
    setError(null)
    try {
      setFile((await window.mail.chooseSettingsFile()) ?? file)
    } catch (e) {
      setError((e as Error).message)
    }
  }
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setBusy(true)
    setError(null)
    try {
      setResult(await window.mail.importSettings(password))
      onImported()
    } catch (e) {
      setError((e as Error).message)
    }
    setBusy(false)
  }

  if (result) {
    return (
      <div className="account-form">
        <h2>Your settings are imported</h2>
        <p>{result.summary}</p>
        {result.notes.map((n) => <p key={n} className="form-warning">{n}</p>)}
        <footer className="end"><button autoFocus className="primary" onClick={onClose}>Done</button></footer>
      </div>
    )
  }
  return (
    <form className="account-form" onSubmit={submit}>
      <h2>Import settings</h2>
      <p className="step-note">Adds the accounts, tags, rules and contacts from the file to those in this app. The settings for all accounts are replaced by those in the file, and so are the settings of accounts you have in both.</p>
      <fieldset disabled={busy}>
        <div className="choose-file">
          <button type="button" autoFocus onClick={choose}>{file ? 'Choose another file' : 'Choose file'}</button>
          <span>{file ?? 'No file chosen'}</span>
        </div>
        {file && (
          <label>Password of the file
            <input key={file} type="password" autoFocus required value={password} onChange={(e) => setPassword(e.target.value)} />
          </label>
        )}
      </fieldset>
      {error && <p className="form-error" role="alert">{error}</p>}
      <footer className="end">
        <button type="button" onClick={onClose}>Cancel</button>
        <button type="submit" className="primary" disabled={busy || !file}>{busy ? 'Importing…' : 'Import'}</button>
      </footer>
    </form>
  )
}
