import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { type AiChange, type AiCheck, type AiMethod, type AiSettings, type AiSetup, type AiChoice, MAX_PROMPT } from '../../shared/types.ts'
import { CHATGPT_USAGE } from './Summary.tsx'

export const METHOD_NAMES: Record<AiChoice, string> = { chatgpt: 'ChatGPT', claude: 'Claude', vllm: 'vLLM server', off: 'Off' }

const LANGUAGES = ['English', 'Bulgarian', 'German', 'French', 'Spanish', 'Italian']

/** The settings of the AI services while they are being edited. */
export function useAi() {
  const [setup, setSetup] = useState<AiSetup | null>(null)
  const [change, setChange] = useState<AiChange | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    window.mail.aiSetup().then((loaded) => {
      setSetup(loaded)
      setChange({ settings: loaded.settings, keys: {} })
    }, (e: Error) => setError(e.message))
  }, [])
  return { setup, change, error, onSetup: setSetup, onChange: setChange }
}

type AiState = ReturnType<typeof useAi>

/** The settings of the chosen service. All accounts that use it share them. */
export function ServiceFields({ method, open, ai: { setup, change, onSetup, onChange } }: { method: AiMethod; open: boolean; ai: AiState }) {
  return setup && change && <Service key={method} open={open} method={method} setup={setup} change={change} onSetup={onSetup} onChange={onChange} />
}

/** How summaries and replies are written, whichever service does it. */
export function WritingFields({ ai: { setup, change, onChange } }: { ai: AiState }) {
  if (!setup || !change) return null
  const { settings } = change
  const set = (part: Partial<AiSettings>) => onChange({ ...change, settings: { ...settings, ...part } })
  return (
    <>
      <details className="group">
        <summary>Summary settings</summary>
        <div className="server">
          <label>Length
            <select value={settings.length} onChange={(e) => set({ length: e.target.value as AiSettings['length'] })}>
              <option value="brief">Brief</option>
              <option value="standard">Standard</option>
              <option value="detailed">Detailed</option>
            </select>
          </label>
          <label>Language
            <input list="summary-languages" value={settings.language} placeholder="Same as message" onChange={(e) => set({ language: e.target.value })} />
            <datalist id="summary-languages">{LANGUAGES.map((l) => <option key={l} value={l} />)}</datalist>
          </label>
        </div>
        <PromptField label="Summary prompt" note="What the AI is told about writing summaries. The length and language are added to it."
          value={settings.prompt} standard={setup.defaultPrompt} onChange={(prompt) => set({ prompt })} />
      </details>
      <details className="group">
        <summary>AI reply settings</summary>
        <PromptField label="Reply prompt"
          note="What the AI is told about writing replies: the tone, the length, how you greet and sign. What you ask for in a reply's own window comes on top of it."
          value={settings.replyPrompt} standard={setup.defaultReplyPrompt} onChange={(replyPrompt) => set({ replyPrompt })} />
      </details>
    </>
  )
}

interface PromptProps {
  label: string
  note: string
  /** Empty for the standard one. */
  value: string
  standard: string
  onChange(value: string): void
}

function PromptField({ label, note, value, standard, onChange }: PromptProps) {
  const prompt = value || standard
  return (
    <>
      <label>{label}
        <textarea rows={8} maxLength={MAX_PROMPT} value={prompt} onChange={(e) => onChange(e.target.value)} />
        <small>{note}</small>
      </label>
      {prompt !== standard && <button type="button" className="link" onClick={() => onChange('')}>Use the default prompt</button>}
    </>
  )
}

interface ServiceProps {
  method: AiMethod
  /** Whether it starts open, as for a service that was just picked. */
  open: boolean
  setup: AiSetup
  change: AiChange
  /** After signing in or out, which takes effect without saving. */
  onSetup(setup: AiSetup): void
  onChange(change: AiChange): void
}

function Service({ method, open, setup, change, onSetup, onChange }: ServiceProps) {
  const { settings, keys } = change
  const [check, setCheck] = useState<AiCheck | null>(null)
  const [checking, setChecking] = useState(false)
  // Raised when there is something new to try, but not with every letter typed.
  const [attempt, setAttempt] = useState(0)
  const [signIn, setSignIn] = useState({ waiting: false, note: '' })
  const latest = useRef(change)
  latest.current = change

  const auth = method === 'vllm' ? 'key' : settings[method].auth
  const hasKey = keys[method] !== undefined ? keys[method] !== '' : setup.keys[method]
  const usable = method === 'vllm' ? settings.vllm.url.trim() !== '' : auth === 'key' ? hasKey : method === 'chatgpt' ? setup.chatgpt.plan : setup.claudeSignedIn

  useEffect(() => {
    setCheck(null)
    if (!usable) return
    let current = true
    setChecking(true)
    void window.mail.checkAi(method, latest.current).then((result) => {
      if (!current) return
      setCheck(result)
      setChecking(false)
    })
    return () => {
      current = false
      setChecking(false)
    }
  }, [method, usable, auth, attempt])

  const refresh = useCallback(async (note = '') => {
    onSetup(await window.mail.aiSetup())
    setSignIn({ waiting: false, note })
    setAttempt((n) => n + 1)
  }, [onSetup])

  // The Claude sign-in finishes in a browser and a console window, which don't report back.
  useEffect(() => {
    if (method !== 'claude' || auth !== 'signin') return
    const onFocus = () => void refresh()
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [method, auth, refresh])

  // Closing the settings gives up on a sign-in that is still waiting.
  useEffect(() => () => { if (method === 'chatgpt') void window.mail.cancelAiSignIn() }, [method])

  const connect = async (another = false) => {
    setSignIn((s) => ({ ...s, waiting: true, note: '' }))
    try {
      await window.mail.signInToAi(method as 'chatgpt' | 'claude', another)
      await refresh(method === 'chatgpt' ? 'You are now using your ChatGPT plan.' : 'Sign in in the browser, then close the console window and come back here.')
    } catch (e) {
      setSignIn((s) => ({ ...s, waiting: false, note: (e as Error).message }))
    }
  }

  const signOut = async () => {
    const told = await window.mail.signOutOfAi()
    await refresh(told ? 'Signed out.' : "Signed out here, but OpenAI couldn't be told. You can also disconnect the app in ChatGPT's settings.")
  }

  const set = <M extends AiMethod>(m: M, part: Partial<AiSettings[M]>) => onChange({ ...change, settings: { ...settings, [m]: { ...settings[m], ...part } } })
  const retry = () => setAttempt((n) => n + 1)

  const models = (value: string, onPick: (model: string) => void, rules = false) => (
    <label>{rules ? 'Rules model' : 'Model'}
      <select value={value} disabled={!check?.good && !value} onChange={(e) => onPick(e.target.value)}>
        <option value="">{rules ? 'Same model' : `Recommended${check?.standard ? ` (${check.standard})` : ''}`}</option>
        {value && !check?.models.some((m) => m.id === value) && <option value={value}>{value}</option>}
        {check?.models.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
      </select>
    </label>
  )
  const keyField = (label: string, hint: ReactNode) => (
    <div>
      <label>{label}
        <input type="password" autoComplete="off" value={keys[method] ?? ''} onBlur={() => keys[method] !== undefined && retry()}
          placeholder={setup.keys[method] && keys[method] === undefined ? 'Saved' : method === 'vllm' ? 'None' : ''}
          onChange={(e) => {
            // Emptied again: the saved one stays, unless it is removed below.
            const { [method]: _, ...others } = keys
            onChange({ settings, keys: e.target.value ? { ...keys, [method]: e.target.value } : others })
          }} />
        <small>{hint}</small>
      </label>
      {setup.keys[method] && keys[method] === undefined && <button type="button" className="link" onClick={() => onChange({ settings, keys: { ...keys, [method]: '' } })}>Remove the saved key</button>}
    </div>
  )

  // Seen while closed too, as nothing works until it is solved.
  const problem = !usable ? 'Not set up yet' : check && !check.good ? 'Not working' : null

  return (
    <details className="group" open={open}>
    <summary>{METHOD_NAMES[method]} settings{problem && <span className="service-problem">{problem}</span>}</summary>
    <div className="service">
      {method === 'chatgpt' && <>
        <label>Pay with
          <select value={settings.chatgpt.auth} onChange={(e) => set('chatgpt', { auth: e.target.value as 'account' | 'key' })}>
            <option value="account">My ChatGPT plan (sign in)</option>
            <option value="key">An OpenAI API key</option>
          </select>
        </label>
        {auth === 'account' ? <>
          {models(settings.chatgpt.model, (model) => set('chatgpt', { model }))}
          {models(settings.chatgpt.rulesModel, (rulesModel) => set('chatgpt', { rulesModel }), true)}
          <div className="google-account">
            <p className="step-note">{setup.chatgpt.signedIn ? `Signed in as ${setup.chatgpt.who || 'your ChatGPT account'}.` : 'Not signed in.'}</p>
            {signIn.waiting ? <button type="button" onClick={() => void window.mail.cancelAiSignIn()}>Stop waiting</button>
              : setup.chatgpt.signedIn && setup.chatgpt.plan ? <button type="button" onClick={signOut}>Sign out</button>
                : <button type="button" className="primary" onClick={() => connect()}>Continue with ChatGPT</button>}
          </div>
          {!signIn.waiting && setup.chatgpt.who && <button type="button" className="link" onClick={() => connect(true)}>Use another account</button>}
          <small>What the app asks counts towards your plan, with no API charges. See or limit it in <a href={CHATGPT_USAGE} target="_blank" rel="noreferrer">ChatGPT's usage settings</a>.</small>
        </> : <>
          {keyField('API key', 'From platform.openai.com. Use is billed to that OpenAI account.')}
          {models(settings.chatgpt.keyModel, (keyModel) => set('chatgpt', { keyModel }))}
          {models(settings.chatgpt.keyRulesModel, (keyRulesModel) => set('chatgpt', { keyRulesModel }), true)}
        </>}
      </>}
      {method === 'claude' && <>
        <label>Pay with
          <select value={settings.claude.auth} onChange={(e) => set('claude', { auth: e.target.value as 'signin' | 'key' })}>
            <option value="signin">My Claude Console sign-in</option>
            <option value="key">An Anthropic API key</option>
          </select>
        </label>
        {auth === 'signin' ? <>
          {models(settings.claude.model, (model) => set('claude', { model }))}
          {models(settings.claude.rulesModel, (rulesModel) => set('claude', { rulesModel }), true)}
          <div className="google-account">
            <p className="step-note">{setup.claudeSignedIn ? 'Signed in to the Claude Console.' : 'Not signed in.'}</p>
            <button type="button" disabled={signIn.waiting} onClick={() => connect()}>{setup.claudeSignedIn ? 'Sign in again' : 'Sign in'}</button>
          </div>
          <small>Billed to your Console organization as API use. A claude.ai plan (Pro or Max) can't be used by other apps.</small>
        </> : <>
          {keyField('API key', 'From platform.claude.com, under Settings, API keys.')}
          {models(settings.claude.model, (model) => set('claude', { model }))}
          {models(settings.claude.rulesModel, (rulesModel) => set('claude', { rulesModel }), true)}
        </>}
      </>}
      {method === 'vllm' && <>
        <label>Address
          <input value={settings.vllm.url} spellCheck={false} placeholder="http://gpu-server:8000" onBlur={retry} onChange={(e) => set('vllm', { url: e.target.value })} />
          <small>A server started with "vllm serve", or another with an OpenAI-compatible API. Your mail goes only there.</small>
        </label>
        {keyField('API key', 'Only if the server was started with one.')}
        {models(settings.vllm.model, (model) => set('vllm', { model }))}
        {models(settings.vllm.rulesModel, (rulesModel) => set('vllm', { rulesModel }), true)}
      </>}
      <p role="status" className={check && !check.good ? 'service-problem' : 'step-note'}>
        {signIn.waiting && method === 'chatgpt' ? 'Continue in your browser…' : signIn.note || (checking ? 'Connecting…' : check?.text)}
        {signIn.note && check && !check.good && ` ${check.text}`}
      </p>
    </div>
    </details>
  )
}
