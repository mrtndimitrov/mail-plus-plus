// Draws the app icon and writes icon.svg, icon.png, icon.ico and badges.png next to this file.
// Run with: npx electron build/make-icons.mjs
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { app, BrowserWindow } from 'electron'

const here = import.meta.dirname
const NAVY = '#22345c', BLUE = '#2f5fd0', PAPER = '#ffffff', FOLD = '#c3d0ea', GOLD = '#ffbf3f'

/** A four-pointed spark. */
const spark = (x, y, r, waist = 0.16) => {
  const w = r * waist
  return `M${x} ${y - r}C${x + w} ${y - w * 1.6} ${x + w * 1.6} ${y - w} ${x + r} ${y}C${x + w * 1.6} ${y + w} ${x + w} ${y + w * 1.6} ${x} ${y + r}C${x - w} ${y + w * 1.6} ${x - w * 1.6} ${y + w} ${x - r} ${y}C${x - w * 1.6} ${y - w} ${x - w} ${y - w * 1.6} ${x} ${y - r}Z`
}

/** A postage stamp like the accounts have in the app: an envelope sealed with a spark. */
function stamp() {
  const from = 92, to = 932, holes = 8, step = (to - from) / holes
  const at = Array.from({ length: holes + 1 }, (_, i) => from + i * step)
  const punched = at.flatMap((p) => [[p, from], [p, to], [from, p], [to, p]])
    .map(([x, y]) => `<circle cx="${x}" cy="${y}" r="27"/>`).join('')
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">
  <defs>
    <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${NAVY}"/><stop offset="1" stop-color="${BLUE}"/></linearGradient>
    <mask id="holes"><rect width="1024" height="1024" fill="#fff"/><g fill="#000">${punched}</g></mask>
    <clipPath id="letter"><rect x="222" y="356" width="580" height="396" rx="34"/></clipPath>
  </defs>
  <rect x="${from}" y="${from}" width="${to - from}" height="${to - from}" fill="${PAPER}" mask="url(#holes)"/>
  <rect x="158" y="158" width="708" height="708" rx="20" fill="url(#sky)"/>
  <g clip-path="url(#letter)">
    <rect x="222" y="356" width="580" height="396" fill="${PAPER}"/>
    <path d="M222 752 440 556M802 752 584 556" stroke="${FOLD}" stroke-width="20"/>
    <path d="M206 350 512 606 818 350" fill="#dbe5f8" stroke="${FOLD}" stroke-width="20" stroke-linejoin="round"/>
  </g>
  <path d="${spark(512, 588, 150, 0.2)}" fill="${GOLD}" stroke="${NAVY}" stroke-width="24" stroke-linejoin="round" paint-order="stroke"/>
  <path d="${spark(742, 268, 66)}" fill="${GOLD}"/>
</svg>
`
}

/** The same idea with less detail, for sizes where the perforations would turn to noise. */
function small() {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">
  <rect width="32" height="32" rx="6" fill="${BLUE}"/>
  <rect x="3" y="7" width="26" height="19" rx="2.500" fill="${PAPER}"/>
  <path d="M3 8 16 17 29 8V7H3Z" fill="#b9caef"/>
  <path d="${spark(16, 17.500, 7.500, 0.26)}" fill="${GOLD}" stroke="${NAVY}" stroke-width="1.800" stroke-linejoin="round" paint-order="stroke"/>
</svg>
`
}

/** The taskbar badges side by side: 1 to 99, then "99+" (see src/main/badge.ts). */
function badges() {
  const labels = [...Array.from({ length: 99 }, (_, i) => String(i + 1)), '99+']
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 3200 32">${labels.map((label, i) => {
    const size = [25, 21, 16][label.length - 1], x = i * 32 + 16
    return `<circle cx="${x}" cy="16" r="16" fill="#c8201f"/><text x="${x}" y="${16 + size * 0.36}" font-family="Segoe UI, Arial, sans-serif" font-weight="700" font-size="${size}" letter-spacing="${label.length > 1 ? -1 : 0}" text-anchor="middle" fill="#fff">${label}</text>`
  }).join('')}</svg>`
}

/** An .ico file holding a PNG for each size. */
function ico(images) {
  const header = Buffer.alloc(6 + images.length * 16)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(images.length, 4)
  let offset = header.length
  images.forEach(({ size, png }, i) => {
    const at = 6 + i * 16
    header.writeUInt8(size % 256, at)
    header.writeUInt8(size % 256, at + 1)
    header.writeUInt16LE(1, at + 4)
    header.writeUInt16LE(32, at + 6)
    header.writeUInt32LE(png.length, at + 8)
    header.writeUInt32LE(offset, at + 12)
    offset += png.length
  })
  return Buffer.concat([header, ...images.map((i) => i.png)])
}

app.whenReady().then(async () => {
  const window = new BrowserWindow({ show: false })
  await window.loadURL('data:text/html,<title>icons</title>')
  const draw = async (svg, size, width = size) => {
    const sized = svg.replace('<svg ', `<svg width="${width}" height="${size}" `)
    const url = await window.webContents.executeJavaScript(`(async () => {
      const image = new Image()
      image.src = 'data:image/svg+xml;base64,${Buffer.from(sized).toString('base64')}'
      await image.decode()
      const canvas = Object.assign(document.createElement('canvas'), { width: ${width}, height: ${size} })
      canvas.getContext('2d').drawImage(image, 0, 0, ${width}, ${size})
      return canvas.toDataURL('image/png')
    })()`)
    return Buffer.from(url.split(',')[1], 'base64')
  }
  // Windows icons fill their square; macOS and Linux expect a margin.
  const full = stamp(), filled = full.replace('viewBox="0 0 1024 1024"', 'viewBox="84 84 856 856"')
  writeFileSync(join(here, 'icon.svg'), full)
  writeFileSync(join(here, 'icon.png'), await draw(full, 1024))
  const images = []
  for (const size of [16, 20, 24, 32, 40, 48, 64, 128, 256]) images.push({ size, png: await draw(size < 48 ? small() : filled, size) })
  writeFileSync(join(here, 'icon.ico'), ico(images))
  writeFileSync(join(here, 'badges.png'), await draw(badges(), 32, 3200))
  app.quit()
})
