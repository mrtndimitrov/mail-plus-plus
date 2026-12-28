import { type FormEvent, useEffect, useState } from 'react'
import { AI_METHODS, type Account, type AiChoice, type Defaults, MAX_CHECK_SECONDS, MIN_CHECK_SECONDS } from '../../shared/types.ts'
import { METHOD_NAMES, ServiceFields, WritingFields, useAi } from './AiSettings.tsx'
import { Modal } from './Modal.tsx'
import { ExportForm, ImportForm } from './Transfer.tsx'

interface Props {
  defaults: Defaults
  accounts: Account[]
  onClose(): void
}

/** The defaults that every account follows unless its own settings say otherwise. */
export function Settings({ defaults, accounts, onClose }: Props) {
  const [showImages, setShowImages] = useState(defaults.showImages)
  const [showImagesInJunk, setShowImagesInJunk] = useState(defaults.showImagesInJunk)
  const [checkSeconds, setCheckSeconds] = useState(String(defaults.checkSeconds))
  const [method, setMethod] = useState(defaults.ai)
  const ai = useAi()
  const [error, setError] = useState<string | null>(null)
  const [version, setVersion] = useState('')
  const [autoUpdate, setAutoUpdate] = useState<{ was: boolean; now: boolean } | null>(null)
  useEffect(() => {
    void window.mail.updateSetup().then(({ current, auto }) => {
      setVersion(current)
      setAutoUpdate({ was: auto, now: auto })
    })
  }, [])

  const [transfer, setTransfer] = useState<'export' | 'import' | null>(null)
  /** What is shown here is out of date then. */
  const [imported, setImported] = useState(false)
  const closeTransfer = () => (imported ? onClose() : setTransfer(null))

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    try {
      if (ai.change) await window.mail.setAi(ai.change)
      if (autoUpdate && autoUpdate.now !== autoUpdate.was) await window.mail.setAutoUpdate(autoUpdate.now)
      await window.mail.setDefaults({ showImages, showImagesInJunk, checkSeconds: Number(checkSeconds), ai: method })
      onClose()
    } catch (e) {
      setError((e as Error).message)
    }
  }

  /** Names the accounts that a default doesn't reach. */
  const exceptions = (key: keyof Defaults) => {
    const names = accounts.filter((a) => a.own[key] !== null).map((a) => a.name)
    return names.length > 0 && <small className="exceptions">Set separately for {names.join(', ')}.</small>
  }

  return (
    <>
    <form className="account-form wide" onSubmit={submit}>
      <h2>Settings for all accounts</h2>
      <p className="step-note">An account can have its own check time, image options and AI service, in that account's settings.</p>
      <fieldset>
        <label>Seconds between checks for new mail
          <input type="number" autoFocus required min={MIN_CHECK_SECONDS} max={MAX_CHECK_SECONDS} value={checkSeconds}
            onChange={(e) => setCheckSeconds(e.target.value)} />
          {exceptions('checkSeconds')}
        </label>
        <label className="check">
          <input type="checkbox" checked={showImages} onChange={(e) => setShowImages(e.target.checked)} />
          <span>Show images in messages<small>Senders may be able to tell when you open their mail.</small>{exceptions('showImages')}</span>
        </label>
        <label className="check">
          <input type="checkbox" checked={showImagesInJunk} onChange={(e) => setShowImagesInJunk(e.target.checked)} />
          <span>Show images in the Junk folder<small>Opening spam with images can confirm that your address is in use.</small>{exceptions('showImagesInJunk')}</span>
        </label>
      </fieldset>
      <h3>AI</h3>
      <fieldset>
        <label className="choice">AI service
          <select value={method} onChange={(e) => setMethod(e.target.value as AiChoice)}>
            {[...AI_METHODS, 'off' as const].map((m) => <option key={m} value={m}>{METHOD_NAMES[m]}</option>)}
          </select>
          {method !== 'off' && <small>Gets a message's text, subject, sender and date when you click Summarize or AI reply, and new mail only if you allow it under Rules.</small>}
          {exceptions('ai')}
        </label>
        {method !== 'off' && <ServiceFields method={method} open={method !== defaults.ai} ai={ai} />}
        {(method !== 'off' || accounts.some((a) => a.own.ai && a.own.ai !== 'off')) && <WritingFields ai={ai} />}
      </fieldset>
      <h3>Another computer</h3>
      <fieldset>
        <div className="transfer">
          <button type="button" onClick={() => setTransfer('export')}>Export settings</button>
          <button type="button" onClick={() => setTransfer('import')}>Import settings</button>
          <small>Takes your accounts with their passwords, and everything set up here, to the app on another computer in an encrypted file. Changes above that aren't saved yet are left out.</small>
        </div>
      </fieldset>
      <h3>New versions</h3>
      <fieldset>
        <label className="check">
          <input type="checkbox" disabled={!autoUpdate} checked={autoUpdate?.now ?? false}
            onChange={(e) => setAutoUpdate({ was: autoUpdate!.was, now: e.target.checked })} />
          <span>Check for new versions<small>Asks GitHub once a day. Nothing is downloaded or installed by itself.</small></span>
        </label>
        <UpdateNow version={version} />
      </fieldset>
      {(error ?? ai.error) && <p className="form-error" role="alert">{error ?? ai.error}</p>}
      <footer className="end">
        <button type="button" onClick={onClose}>Cancel</button>
        <button type="submit" className="primary">Save changes</button>
      </footer>
    </form>
    {transfer && (
      <Modal onClose={closeTransfer}>
        {transfer === 'export' ? <ExportForm onClose={closeTransfer} /> : <ImportForm onImported={() => setImported(true)} onClose={closeTransfer} />}
      </Modal>
    )}
    </>
  )
}

/** Asks for the newest version right away. */
function UpdateNow({ version }: { version: string }) {
  const [busy, setBusy] = useState(false)
  const [answer, setAnswer] = useState<string | null>(null)
  const [newer, setNewer] = useState(false)

  const check = async () => {
    setBusy(true)
    setNewer(false)
    setAnswer('Checking…')
    try {
      const { latest, newer } = await window.mail.checkUpdate()
      setNewer(newer)
      setAnswer(newer ? `Mail++ ${latest} is available. You have ${version}.` : `You have the newest version, ${version}.`)
    } catch (e) {
      setAnswer((e as Error).message)
    }
    setBusy(false)
  }

  return (
    <div className="updates">
      <button type="button" disabled={busy} onClick={check}>Check now</button>
      <span role="status">{answer ?? (version && `You have version ${version}.`)}</span>
      {newer && <button type="button" className="link" onClick={() => void window.mail.getUpdate()}>Get it</button>}
    </div>
  )
}
