import DOMPurify from 'dompurify'

// Links open in the browser through the window-open handler in the main process.
DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName === 'A' || node.tagName === 'AREA') {
    node.setAttribute('target', '_blank')
    node.setAttribute('rel', 'noopener noreferrer')
  }
})

const FORBID_TAGS = ['form', 'input', 'button', 'select', 'textarea', 'link', 'meta', 'base']

export const escapeHtml = (text: string) =>
  text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)

export const textToHtml = (text: string) =>
  `<div style="white-space:pre-wrap">${escapeHtml(text).replace(/https?:\/\/(?:(?!&quot;|&lt;|&gt;)[^\s])+[^\s.,;:!?)\]]/g, '<a href="$&">$&</a>')}</div>`

/** Plain text as the editor itself would hold it, with a block for each line. */
export const linesToHtml = (text: string) => text.split(/\r?\n/).map((line) => `<div>${escapeHtml(line) || '<br>'}</div>`).join('')

/** A whole document, for a frame of its own. */
export const sanitizeDocument = (html: string): Element =>
  DOMPurify.sanitize(html, { WHOLE_DOCUMENT: true, RETURN_DOM: true, FORBID_TAGS })!

/**
 * Message content to quote in the text editor, which is part of the app's own page. Style sheets,
 * classes and ids are left out, as they would mix with those of the app.
 */
export function quotable(html: string, images: boolean): string {
  const body = DOMPurify.sanitize(html, {
    RETURN_DOM: true, FORBID_TAGS: [...FORBID_TAGS, 'style', 'svg', 'math', 'audio', 'video'], FORBID_ATTR: ['class', 'id', 'name']
  })!
  if (!images) {
    for (const element of body.querySelectorAll<HTMLElement>('*')) {
      for (const name of ['src', 'srcset', 'background']) {
        if (element.hasAttribute(name) && !/^\s*data:/i.test(element.getAttribute(name)!)) element.removeAttribute(name)
      }
      // Any property can load an image, and escapes can hide the address.
      if (/url|image|\\/i.test(element.getAttribute('style') ?? '')) element.removeAttribute('style')
    }
  }
  return body.innerHTML
}
