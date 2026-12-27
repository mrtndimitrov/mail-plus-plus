import { createHash } from 'node:crypto'
import type { Tag, TagInput } from '../shared/types.ts'

/** The keywords Thunderbird and others use for these names, so both programs show the same tag. */
const COMMON: Record<string, string> = {
  important: '$label1', urgent: '$label1', work: '$label2', personal: '$label3', 'to do': '$label4', later: '$label5'
}
/** Set by mail programs and servers for their own purposes. */
const RESERVED = ['junk', 'nonjunk', 'notjunk', 'forwarded']

/**
 * The IMAP keyword that stands for a tag on the server. Made from the name alone, so the same name
 * leads to the same tag on another computer. Servers only take short, plain ASCII.
 */
function keywordFor(name: string, taken: Set<string>): string {
  const lower = name.toLowerCase()
  const common = COMMON[lower]
  if (common && !taken.has(common)) return common
  const plain = /^[a-z0-9][a-z0-9 _-]*$/.test(lower) && !RESERVED.includes(lower)
  const base = plain ? lower.replaceAll(' ', '_') : `tag-${createHash('sha256').update(lower).digest('hex').slice(0, 16)}`
  let keyword = base
  for (let n = 2; taken.has(keyword); n++) keyword = `${base}-${n}`
  return keyword
}

/** Checks an edited list of tags. Existing ones keep their keyword, and with it their messages. */
export function resolveTags(input: TagInput[], current: Tag[]): (TagInput & { keyword: string })[] {
  const known = new Map(current.map((t) => [t.id, t.keyword]))
  const taken = new Set(input.flatMap((t) => (t.id === null ? [] : known.get(t.id) ?? [])))
  const names = new Set<string>()
  return input.map((tag) => {
    const name = tag.name.trim().replace(/\s+/g, ' ')
    if (!name) throw new Error('Every tag needs a name.')
    if (name.length > 40) throw new Error('A tag name can have up to 40 characters.')
    if (names.has(name.toLowerCase())) throw new Error(`There are two tags named “${name}”.`)
    if (!/^#[0-9a-f]{6}$/i.test(tag.color)) throw new Error(`Choose a color for “${name}”.`)
    names.add(name.toLowerCase())
    const existing = tag.id === null ? undefined : known.get(tag.id)
    const keyword = existing ?? keywordFor(name, taken)
    taken.add(keyword)
    return { id: existing ? tag.id : null, name, color: tag.color.toLowerCase(), keyword }
  })
}
