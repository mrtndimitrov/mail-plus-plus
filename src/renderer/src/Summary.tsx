import DOMPurify from 'dompurify'
import { marked } from 'marked'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Summary, SummaryProgress } from '../../shared/types.ts'
import { Icon } from './Icon.tsx'
import { shortDate } from './format.ts'

export const CHATGPT_USAGE = 'https://chatgpt.com/settings/usage'

/** Text the model wrote after reading someone's mail, so nothing in it may load or link to anything. */
const ALLOWED_TAGS = ['p', 'br', 'ul', 'ol', 'li', 'strong', 'em', 'del', 'code', 'pre', 'blockquote', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'table', 'thead', 'tbody', 'tr', 'th', 'td']
const toHtml = (markdown: string) => DOMPurify.sanitize(marked.parse(markdown, { async: false, gfm: true }), { ALLOWED_TAGS, ALLOWED_ATTR: [] })

/** The summary of the open message: the one kept, one being written, or why there is none. */
export function useSummary(id: number, ready: boolean) {
  const [summary, setSummary] = useState<Summary | null>(null)
  const [progress, setProgress] = useState<SummaryProgress | null>(null)
  /** What was written before it was stopped. */
  const [stopped, setStopped] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [open, setOpen] = useState(true)
  const alive = useRef(true)
  const latest = useRef('')
  /** The last pieces of text can arrive after the result, and must not bring the progress back. */
  const running = useRef(false)

  const start = useCallback(async () => {
    latest.current = ''
    running.current = true
    setOpen(true)
    setError(null)
    setStopped(null)
    setProgress((p) => p ?? { messageId: id, text: '', plan: false })
    try {
      const result = await window.mail.summarize(id).finally(() => { running.current = false })
      if (!alive.current) return
      if (result) setSummary(result)
      else setStopped(latest.current)
    } catch (e) {
      if (alive.current) setError((e as Error).message)
    }
    if (alive.current) setProgress(null)
  }, [id])

  useEffect(() => {
    alive.current = true
    const off = window.mail.onSummary((p) => {
      if (p.messageId !== id || !running.current) return
      latest.current = p.text
      setProgress(p)
    })
    return () => {
      alive.current = false
      off()
    }
  }, [id])

  useEffect(() => {
    if (!ready) return
    let current = true
    window.mail.keptSummary(id).then((kept) => {
      if (!current) return
      setSummary((s) => s ?? kept.summary)
      // Started before this message was left and opened again.
      if (kept.progress) {
        void start()
        latest.current = kept.progress.text
        setProgress(kept.progress)
      }
    }, () => {})
    return () => { current = false }
  }, [id, ready, start])

  return {
    summary, progress, stopped, error, open, start,
    /** A summary that is still right is shown again without asking the service. */
    show: () => (summary && !summary.outdated && !error && stopped === null ? setOpen(true) : void start()),
    close: () => {
      if (progress) void window.mail.stopSummary(id)
      setOpen(false)
    }
  }
}

export function SummaryPanel({ state, onSettings }: { state: ReturnType<typeof useSummary>; onSettings(): void }) {
  const { summary, progress, stopped, error, open, start, close } = state
  const [copied, setCopied] = useState(false)
  const text = progress ? progress.text : error ? '' : stopped ?? summary?.text ?? ''
  const html = useMemo(() => toHtml(text), [text])
  useEffect(() => setCopied(false), [text])
  if (!open || !(progress || error || stopped !== null || summary)) return null

  const done = !progress && !error && stopped === null ? summary : null
  const plan = progress?.plan || done?.plan
  return (
    <section className="summary" aria-label="Summary">
      <header>
        <Icon name="spark" /><h3>Summary</h3>
        <button className="icon-button" title="Close the summary" aria-label="Close the summary" onClick={close}><Icon name="close" /></button>
      </header>
      {text && <div className="summary-text" aria-busy={!!progress} dangerouslySetInnerHTML={{ __html: html }} />}
      {error && <p className="summary-error" role="alert">{error}</p>}
      <footer>
        {progress ? <button className="link" onClick={() => window.mail.stopSummary(progress.messageId)}>Stop</button>
          : <button className="link" onClick={() => void start()}>{error ? 'Try again' : 'Summarize again'}</button>}
        {text && !progress && <button className="link" onClick={() => navigator.clipboard.writeText(text).then(() => setCopied(true))}>{copied ? 'Copied' : 'Copy'}</button>}
        {error && <button className="link" onClick={onSettings}>Open Settings</button>}
        <span role="status">
          {progress && 'Writing the summary…'}
          {stopped !== null && !progress && !error && 'Stopped before the end.'}
          {done && `Written by ${done.model}, ${shortDate(done.date)}.${done.note && ` ${done.note}`}${done.outdated ? ' Your summary settings have changed since.' : ''}`}
        </span>
        {plan && <span>Using ChatGPT plan. <a href={CHATGPT_USAGE} target="_blank" rel="noreferrer">Manage usage</a></span>}
      </footer>
    </section>
  )
}
