import { app, nativeImage, type BrowserWindow, type NativeImage } from 'electron'
import strip from '../../build/badges.png?asset'

/** The strip holds 100 square badges side by side: 1 to 99, then "99+". */
const SIZE = 32, LAST = 100
let badges: NativeImage | undefined

/** Shows the count on the app's taskbar or dock icon; 0 removes it. */
export function showBadge(window: BrowserWindow | null, count: number): void {
  if (process.platform !== 'win32') {
    app.setBadgeCount(count)
    return
  }
  if (!window) return
  if (count === 0) {
    window.setOverlayIcon(null, '')
    return
  }
  // Windows can only lay a picture over the icon, not a number.
  badges ??= nativeImage.createFromPath(strip)
  const badge = badges.crop({ x: (Math.min(count, LAST) - 1) * SIZE, y: 0, width: SIZE, height: SIZE })
  window.setOverlayIcon(badge, `${count} unread`)
}
