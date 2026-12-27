import { type KeyboardEvent, useId, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { addressLine, recipientAt, suggestContacts } from '../../shared/compose.ts'
import type { Contact } from '../../shared/types.ts'
import { Icon } from './Icon.tsx'

interface Props {
  label: string
  value: string
  contacts: Contact[]
  autoFocus?: boolean
  onChange(value: string): void
  /** Absent on a field that has to stay. */
  onRemove?(): void
}

/** A line of recipients that suggests contacts for the one being typed. */
export function RecipientField({ label, value, contacts, autoFocus, onChange, onRemove }: Props) {
  const input = useRef<HTMLInputElement>(null)
  const id = useId()
  /** Where the cursor is, or null while there is nothing to suggest for. */
  const [caret, setCaret] = useState<number | null>(null)
  const [active, setActive] = useState(0)
  const typed = caret === null ? null : recipientAt(value, caret)
  const text = typed?.text ?? ''
  const shown = useMemo(() => suggestContacts(contacts, text, value), [contacts, text, value])

  const choose = (contact: Contact) => {
    const before = value.slice(0, typed!.start)
    const after = value.slice(typed!.end).replace(/^[,;\s]+/, '')
    const start = `${before}${before && !before.endsWith(' ') ? ' ' : ''}${addressLine([contact])}, `
    flushSync(() => {
      onChange(start + after)
      setCaret(null)
    })
    input.current!.setSelectionRange(start.length, start.length)
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (shown.length === 0 || event.ctrlKey || event.metaKey) return
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key]
    if (step) setActive((active + step + shown.length) % shown.length)
    else if (event.key === 'Enter' || (event.key === 'Tab' && !event.shiftKey)) choose(shown[active]!)
    else if (event.key === 'Escape') setCaret(null)
    else return
    event.preventDefault()
  }

  return (
    <div className="recipient">
      <label><span>{label}</span>
        <input ref={input} autoFocus={autoFocus} spellCheck={false} autoComplete="off" value={value}
          role="combobox" aria-expanded={shown.length > 0} aria-controls={id} aria-autocomplete="list"
          aria-activedescendant={shown.length > 0 ? `${id}-${active}` : undefined}
          onChange={(e) => { onChange(e.target.value); setCaret(e.target.selectionStart); setActive(0) }}
          onKeyDown={onKeyDown} onBlur={() => setCaret(null)} />
      </label>
      {onRemove && (
        <button type="button" className="icon-button" aria-label={`Remove ${label}`} title={`Remove ${label}`} onClick={onRemove}><Icon name="close" /></button>
      )}
      {shown.length > 0 && (
        <ul className="suggestions" id={id} role="listbox" aria-label="Suggested contacts">
          {shown.map((c, i) => (
            // Pressing the mouse must not take the focus, which would close the list before the click.
            <li key={c.address} id={`${id}-${i}`} role="option" aria-selected={i === active} onMouseDown={(e) => e.preventDefault()}
              onMouseMove={() => setActive(i)} onClick={() => choose(c)}>
              <span>{c.name || c.address}</span>{c.name && <small>{c.address}</small>}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
