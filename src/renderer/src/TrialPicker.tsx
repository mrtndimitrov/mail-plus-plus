import { useEffect, useState } from 'react'
import { MAX_TRIAL, type MessageSummary, type TrialChoice } from '../../shared/types.ts'
import { shortDate } from './format.ts'

/** What is being picked, also while it isn't complete yet. */
export interface Picked {
  how: 'latest' | 'chosen'
  first: string
  last: string
  from: string
  ids: number[]
}

export const LATEST: Picked = { how: 'latest', first: '1', last: '10', from: '', ids: [] }

export const toChoice = ({ how, first, last, from, ids }: Picked): TrialChoice =>
  how === 'chosen' ? { ids } : { first: Number(first), last: Number(last), from }

/** How many messages that is at most, or 0 when it makes no sense yet. */
export function countOf({ how, first, last, ids }: Picked): number {
  if (how === 'chosen') return ids.length
  const count = Number(last) - Number(first) + 1
  return Number.isInteger(count) && Number(first) >= 1 && count > 0 ? count : 0
}

/** Chooses the messages to try a rule on. */
export function TrialPicker({ inbox, picked, disabled, onPick }: { inbox: number | undefined; picked: Picked; disabled: boolean; onPick(picked: Picked): void }) {
  const [search, setSearch] = useState('')
  const [found, setFound] = useState<MessageSummary[]>([])
  const choosing = picked.how === 'chosen'
  const set = (part: Partial<Picked>) => onPick({ ...picked, ...part })

  useEffect(() => {
    if (!choosing || inbox === undefined) return
    let wanted = true
    void window.mail.messages({ view: inbox, search, limit: 100 }).then((page) => { if (wanted) setFound(page.messages) })
    return () => { wanted = false }
  }, [choosing, inbox, search])

  return (
    <fieldset className="trial-picker" disabled={disabled}>
      <label>Try it on
        <select value={picked.how} onChange={(e) => set({ how: e.target.value as Picked['how'] })}>
          <option value="latest">The latest messages</option>
          <option value="chosen">Messages I choose</option>
        </select>
      </label>
      {!choosing ? <>
        <label>From number
          <input type="number" step="any" value={picked.first} onChange={(e) => set({ first: e.target.value })} />
        </label>
        <label>To number
          <input type="number" step="any" value={picked.last} onChange={(e) => set({ last: e.target.value })} />
        </label>
        <label className="trial-sender">Sent by
          <input value={picked.from} spellCheck={false} placeholder="Anyone" onChange={(e) => set({ from: e.target.value })} />
        </label>
        <small>Number 1 is the newest message in the inbox{picked.from.trim() && ' from this sender'}. Up to {MAX_TRIAL} at a time.</small>
      </> : <>
        <label className="trial-search">Find
          <input type="search" value={search} placeholder="Search sender or subject" onChange={(e) => setSearch(e.target.value)} />
        </label>
        <ul className="trial-list" aria-label="Messages to choose from">
          {found.map((m) => (
            <li key={m.id}>
              <label className="check">
                <input type="checkbox" checked={picked.ids.includes(m.id)} disabled={!picked.ids.includes(m.id) && picked.ids.length >= MAX_TRIAL}
                  onChange={(e) => set({ ids: e.target.checked ? [...picked.ids, m.id] : picked.ids.filter((id) => id !== m.id) })} />
                <span><strong>{m.subject || '(No subject)'}</strong> from {m.from.name || m.from.address}, {shortDate(m.date)}</span>
              </label>
            </li>
          ))}
        </ul>
        <small>
          {found.length === 0 ? 'No messages found. ' : ''}{picked.ids.length} chosen, up to {MAX_TRIAL} at a time. Searching keeps what you chose.{' '}
          {picked.ids.length > 0 && <button type="button" className="link" onClick={() => set({ ids: [] })}>Clear</button>}
        </small>
      </>}
    </fieldset>
  )
}
