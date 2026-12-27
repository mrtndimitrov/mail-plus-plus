import type { Address, MessageDetail } from './types.ts'

export type ComposeKind = 'new' | 'reply' | 'replyAll' | 'forward' | 'draft'

const same = (a: Address, b: Address) => a.address.toLowerCase() === b.address.toLowerCase()

/** Who an answer goes to. Answering your own message continues with the people it was sent to. */
export function replyRecipients(
  message: Pick<MessageDetail, 'from' | 'to' | 'cc'>, replyTo: Address[], own: string, all: boolean
): { to: Address[]; cc: Address[] } {
  const me = { name: '', address: own }
  const mine = same(message.from, me)
  const to = mine ? message.to : replyTo.length > 0 ? replyTo : [message.from]
  const others = mine ? message.cc : [...message.to, ...message.cc]
  const cc = others.filter((a, i) =>
    a.address && !same(a, me) && !to.some((t) => same(t, a)) && others.findIndex((o) => same(o, a)) === i)
  return { to, cc: all ? cc : [] }
}

/** Adds "Re:" or "Fwd:" unless it is there already, also as Bulgarian programs write it. */
export function composeSubject(subject: string, kind: ComposeKind): string {
  if (kind === 'forward') return /^\s*(fwd?|препр)\s*:/i.test(subject) ? subject : `Fwd: ${subject}`
  return /^\s*(re|отг)(\[\d+\])?\s*:/i.test(subject) ? subject : `Re: ${subject}`
}

/** The way addresses are typed. Names with special characters need quotes. */
export const addressLine = (people: Address[]): string =>
  people.filter((a) => a.address).map(({ name, address }) => {
    if (!name || name === address) return address
    return `${/[^\p{L}\p{N} '_-]/u.test(name) ? `"${name.replace(/["\\]/g, '\\$&')}"` : name} <${address}>`
  }).join(', ')

/** What a "mailto:" link asks for. Other fields are left out: a link must not add hidden recipients. */
export function parseMailto(link: string): { to: string; subject: string; text: string } {
  const [path = '', query = ''] = link.replace(/^mailto:/i, '').split('?')
  const decode = (text: string) => {
    try {
      return decodeURIComponent(text)
    } catch {
      return text
    }
  }
  // Unlike in web addresses, "+" stands for itself here.
  const fields = new Map(query.split('&').map((pair) => {
    const [key = '', value = ''] = pair.split(/=(.*)/s)
    return [key.toLowerCase(), decode(value)]
  }))
  return { to: decode(path), subject: fields.get('subject') ?? '', text: fields.get('body') ?? '' }
}

/** The recipient around the cursor in a typed line. Separators within quotes are part of a name. */
export function recipientAt(line: string, caret: number): { start: number; end: number; text: string } {
  let [start, end, quoted] = [0, line.length, false]
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '"') quoted = !quoted
    if (quoted || !/[,;]/.test(line[i]!)) continue
    if (i >= caret) {
      end = i
      break
    }
    start = i + 1
  }
  return { start, end, text: line.slice(start, end).trim() }
}

/** Contacts with every typed word at the start of a word in their name or address. */
export function findContacts<T extends Address>(contacts: T[], text: string): T[] {
  const words = text.toLowerCase().split(/\s+/).filter(Boolean)
  return contacts.filter((c) => {
    const parts = `${c.name} ${c.address}`.toLowerCase()
    return words.every((w) => {
      for (let at = parts.indexOf(w); at >= 0; at = parts.indexOf(w, at + 1)) {
        if (at === 0 || !/[\p{L}\p{N}]/u.test(parts[at - 1]!)) return true
      }
      return false
    })
  })
}

/** A few contacts for what is being typed, without those already in the line. */
export const suggestContacts = <T extends Address>(contacts: T[], text: string, line: string): T[] => {
  if (!text) return []
  const present = new Set(line.toLowerCase().split(/[\s,;<>]+/))
  return findContacts(contacts, text).filter((c) => !present.has(c.address)).slice(0, 6)
}
