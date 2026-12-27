import { type FormEvent, useState } from 'react'
import type { MessageSummary, Tag, TagRule } from '../../shared/types.ts'
import { Icon } from './Icon.tsx'

/** The tags on any of the messages, in the order of the tag list. */
export const tagsOn = (messages: Pick<MessageSummary, 'keywords'>[], tags: Tag[]): Tag[] =>
  tags.filter((t) => messages.some((m) => m.keywords.includes(t.keyword)))

/** Black or white, whichever reads better on the color. */
function inkOn(color: string): string {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(color.slice(i, i + 2), 16) / 255
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b! > 0.179 ? '#000' : '#fff'
}

/** With `rules`, also says which of them put a tag there. */
export function TagChips({ tags, rules = [] }: { tags: Tag[]; rules?: TagRule[] }) {
  if (tags.length === 0) return null
  return (
    <span className="tags">
      {tags.map((t) => {
        const by = rules.find((r) => r.tagId === t.id)
        const chip = <span key={t.id} className="tag" style={{ background: t.color, color: inkOn(t.color) }}>{t.name}</span>
        return !by ? chip : (
          <span key={t.id} className="tag-by" title={[by.rule, by.reason].filter(Boolean).join('\n')}>
            {chip}<small>{by.number ? `by rule ${by.number}` : 'by a removed rule'}</small>
          </span>
        )
      })}
    </span>
  )
}

const NEW_COLORS = ['#0b7285', '#c2255c', '#5c940d', '#e8590c', '#495057', '#1c7ed6']

/** Adds, renames, recolors and removes tags. */
export function TagSettings({ tags, onClose }: { tags: Tag[]; onClose(): void }) {
  const [rows, setRows] = useState(() => tags.map((t) => ({ key: t.id, id: t.id as number | null, name: t.name, color: t.color })))
  const [error, setError] = useState<string | null>(null)

  const change = (key: number, values: { name?: string; color?: string }) =>
    setRows(rows.map((r) => (r.key === key ? { ...r, ...values } : r)))
  const add = () => {
    const color = NEW_COLORS.find((c) => !rows.some((r) => r.color === c)) ?? NEW_COLORS[0]!
    setRows([...rows, { key: -Date.now(), id: null, name: '', color }])
  }
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    try {
      await window.mail.setTags(rows.map(({ id, name, color }) => ({ id, name, color })))
      onClose()
    } catch (e) {
      setError((e as Error).message)
    }
  }

  return (
    <form className="account-form" onSubmit={submit}>
      <h2>Tags</h2>
      <p className="step-note">In the message list, press 1 to 9 to put on or take off the tag in that place, and 0 to take off all tags.</p>
      <ul className="tag-rows">
        {rows.map((r, i) => (
          <li key={r.key}>
            <span className="tag-key">{i < 9 && i + 1}</span>
            <input type="color" aria-label={`Color of ${r.name || 'the new tag'}`} value={r.color} onChange={(e) => change(r.key, { color: e.target.value })} />
            <input aria-label="Tag name" required maxLength={40} autoFocus={r.id === null} value={r.name} onChange={(e) => change(r.key, { name: e.target.value })} />
            <button type="button" className="icon-button" aria-label={`Remove ${r.name || 'the new tag'}`} title="Remove" onClick={() => setRows(rows.filter((x) => x !== r))}>
              <Icon name="trash" />
            </button>
          </li>
        ))}
      </ul>
      <button type="button" className="link" onClick={add}>Add tag</button>
      {rows.length < tags.length && <p className="step-note">Removing a tag takes it off your messages in this app. The messages stay.</p>}
      {error && <p className="form-error" role="alert">{error}</p>}
      <footer className="end">
        <button type="button" onClick={onClose}>Cancel</button>
        <button type="submit" className="primary">Save changes</button>
      </footer>
    </form>
  )
}
