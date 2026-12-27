import { useMemo, useState } from 'react'
import type { MessageDetail } from '../../shared/types.ts'
import { sanitizeDocument, textToHtml } from './sanitize.ts'

const hasRemoteImages = (html: string) =>
  /<[^>]+\s(?:src|srcset|background|poster)\s*=\s*["']?\s*(?:https?:)?\/\//i.test(html) || /url\(\s*["']?\s*(?:https?:)?\/\//i.test(html)

/** Text without a place to break, such as a web address or words joined by non-breaking spaces. */
const UNBROKEN = /[^ \t\r\n]{30,}/

/**
 * Lets long lines wrap where the sender prevented it, so the message fits its width. Short text is left
 * alone: breaking it too would squeeze narrow table columns to a letter per line. Returns the text's length.
 */
function wrapLongLines(element: Element): number {
  if (element.matches('style, title, svg, math')) return 0
  let length = 0
  for (const node of [...element.childNodes]) {
    if (node instanceof Element) length += wrapLongLines(node)
    if (!(node instanceof Text)) continue
    length += node.data.trim().length
    if (!UNBROKEN.test(node.data)) continue
    const parts = node.data.split(/([^ \t\r\n]{30,})/).map((part, i) => {
      if (i % 2 === 0) return part
      const span = element.ownerDocument.createElement('span')
      span.style.overflowWrap = 'anywhere'
      span.textContent = part.replace(/(?<=\S)\u00a0(?=\S)/g, ' ')
      return span
    })
    node.replaceWith(...parts)
  }
  if (length > 60 && element instanceof HTMLElement) element.style.setProperty('text-wrap-mode', 'wrap', 'important')
  return length
}

function buildDocument(message: MessageDetail, images: boolean): string {
  const body = sanitizeDocument(message.html ?? textToHtml(message.text))
  wrapLongLines(body)
  // Remote images tell the sender the message was opened, so each account can have them blocked.
  const policy = `default-src 'none'; style-src 'unsafe-inline'; img-src data:${images ? ' https: http:' : ''}`
  const head = `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}">
    <meta name="referrer" content="no-referrer">
    <style>
      :root { color-scheme: light; background: #fff }
      body { margin: 20px 28px; font: 15px/1.55 system-ui, sans-serif; color: #17233f; overflow-wrap: break-word }
      img { max-width: 100%; height: auto }
      table, div { max-width: 100% }
      a { color: #2456c7 }
    </style>`
  return `<!doctype html>${body.outerHTML.replace(/<head>/i, `<head>${head}`)}`
}

/** Shows untrusted message content: sanitized, script-free, in a sandboxed frame. */
export function MessageBody({ message, showImages }: { message: MessageDetail; showImages: boolean }) {
  const [requested, setRequested] = useState(false)
  const images = showImages || requested
  const document = useMemo(() => buildDocument(message, images), [message, images])
  const blocked = !images && !!message.html && hasRemoteImages(message.html)
  return (
    <>
      {blocked && (
        <div className="notice">
          <span>Remote images are blocked because they can tell the sender you opened this message.</span>
          <button onClick={() => setRequested(true)}>Load images</button>
        </div>
      )}
      <iframe className="body" title="Message content" srcDoc={document} sandbox="allow-popups" />
    </>
  )
}
