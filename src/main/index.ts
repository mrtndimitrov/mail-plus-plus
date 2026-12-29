import { randomUUID } from 'node:crypto'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { app, BrowserWindow, dialog, ipcMain, nativeTheme, safeStorage, shell } from 'electron'
import icoIcon from '../../build/icon.ico?asset'
import pngIcon from '../../build/icon.png?asset'
import { addressLine, type ComposeKind } from '../shared/compose.ts'
import { providerOf } from '../shared/providers.ts'
import type { ApiMethod, MailApi, Result } from '../shared/types.ts'
import { showBadge } from './badge.ts'
import { discover } from './discover.ts'
import { BrowserSignIn, GOOGLE, MICROSOFT } from './browser-sign-in.ts'
import { Mail, type PasswordVault, type SignIns } from './mail.ts'
import { Replies } from './replies.ts'
import { Rules } from './rules.ts'
import { Services } from './services.ts'
import { Store } from './store.ts'
import { Summaries } from './summaries.ts'
import { Transfer } from './transfer.ts'
import { DOWNLOAD_PAGE, Updates } from './update.ts'

// The app was called Mail before, and its data stays where it was. Tests choose their own folder.
if (!app.commandLine.hasSwitch('user-data-dir')) app.setPath('userData', join(app.getPath('appData'), 'Mail'))

/** Soon after the start, so as not to slow it. How often GitHub is really asked is up to Updates. */
const UPDATE_FIRST = 5000
const UPDATE_INTERVAL = 6 * 60 * 60_000

let window: BrowserWindow | null = null
/** The one open in the main window. New messages are sent from it. */
let currentAccount: number | null = null
/** The windows messages are being written in, by draft id. */
const composers = new Map<string, BrowserWindow>()

const vault: PasswordVault = {
  encrypt(password) {
    // On Linux without a keyring, "basic_text" would only obfuscate the password.
    const weak = process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text'
    if (weak || !safeStorage.isEncryptionAvailable()) {
      throw new Error("This computer has no secure password storage. Install a keyring (GNOME Keyring or KWallet) and try again.")
    }
    return safeStorage.encryptString(password)
  },
  decrypt: (data) => safeStorage.decryptString(Buffer.from(data))
}

const SETTINGS_FILES = [{ name: 'Mail++ settings', extensions: ['mailsettings'] }]
const MAX_SETTINGS_FILE = 50 * 1024 * 1024

function openExternal(url: string): void {
  if (/^mailto:/i.test(url)) openComposer({ compose: 'new', mailto: url })
  else if (/^https?:/i.test(url)) void shell.openExternal(url)
}

/** Settings every window shares. Only ever shows the app's own page. */
function openWindow(size: { width: number; height: number; minWidth: number; minHeight: number }, query: Record<string, string> = {}): BrowserWindow {
  const window = new BrowserWindow({
    ...size,
    show: false,
    autoHideMenuBar: true,
    icon: process.platform === 'win32' ? icoIcon : pngIcon,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#141a26' : '#ffffff',
    webPreferences: { preload: join(__dirname, '../preload/index.js') }
  })
  window.once('ready-to-show', () => window.show())

  // Links in messages open in the browser; nothing may navigate the app itself.
  window.webContents.setWindowOpenHandler(({ url }) => {
    openExternal(url)
    return { action: 'deny' }
  })
  window.webContents.on('will-frame-navigate', (event) => {
    // Reloading the page itself is fine (the dev server does it).
    if (event.url !== window.webContents.getURL()) event.preventDefault()
  })

  if (process.env.ELECTRON_RENDERER_URL) void window.loadURL(`${process.env.ELECTRON_RENDERER_URL}?${new URLSearchParams(query)}`)
  else void window.loadFile(join(__dirname, '../renderer/index.html'), { query })
  return window
}

/** A window for writing a message. Several can be open at once, but only one for each draft kept here. */
function openComposer(query: Record<string, string>, draft: string = randomUUID()): void {
  const open = composers.get(draft)
  if (open) return open.focus()
  const composer = openWindow({ width: 780, height: 700, minWidth: 520, minHeight: 420 },
    { ...(currentAccount !== null && { account: String(currentAccount) }), ...query, draft })
  composers.set(draft, composer)
  // An open draft isn't listed.
  window?.webContents.send('changed')
  composer.on('closed', () => {
    composers.delete(draft)
    // Its draft can be listed again.
    window?.webContents.send('changed')
  })
  // Its shortcuts, such as reload, would lose the text.
  if (process.platform !== 'darwin') composer.removeMenu()
  // The page stays open to ask what to do with something unsent, also when the whole app is closing.
  composer.webContents.on('will-prevent-unload', () => {
    composer.show()
    composer.focus()
  })
}

function createWindow(onShow: () => void): void {
  window = openWindow({ width: 1280, height: 820, minWidth: 860, minHeight: 520 })
  // Windows drops a badge set before the window has a taskbar button.
  window.on('show', onShow)
  window.on('closed', () => { window = null })
  const { webContents } = window
  webContents.on('before-input-event', (_event, input) => {
    // Held down, it would go on through the list.
    const plain = !input.isAutoRepeat && !input.shift && !input.control && !input.alt && !input.meta
    if (input.type === 'keyDown' && input.key === 'Delete' && plain) webContents.send('delete-key')
  })
}

/** The browser sign-ins this copy of the app is set up for. */
function createSignIns(): SignIns {
  const { MAIN_VITE_GOOGLE_CLIENT_ID: google, MAIN_VITE_GOOGLE_CLIENT_SECRET: clientSecret, MAIN_VITE_MICROSOFT_CLIENT_ID: microsoft } = import.meta.env
  return {
    ...(google && clientSecret && { google: new BrowserSignIn({ ...GOOGLE, clientId: google, clientSecret }, openExternal) }),
    ...(microsoft && { microsoft: new BrowserSignIn({ ...MICROSOFT, clientId: microsoft }, openExternal) })
  }
}

function registerApi(mail: Mail, store: Store, signIns: SignIns, services: Services, summaries: Summaries, replies: Replies, rules: Rules, transfer: Transfer, updates: Updates, changed: () => void): void {
  /** The exported file to import, once its password is known. */
  let settingsFile: string | null = null
  const api: Pick<MailApi, ApiMethod> = {
    state: async () => ({ ...mail.state(), ruleProblems: rules.problems(), update: updates.notice() }),
    messages: async (query) => mail.messages(query),
    message: (id) => mail.message(id),
    setSeen: (ids, seen) => mail.setFlag(ids, 'seen', seen),
    setFlagged: (ids, flagged) => mail.setFlag(ids, 'flagged', flagged),
    setTag: (ids, tagId, on) => mail.setTag(ids, tagId, on),
    setTags: async (tags) => mail.setTags(tags),
    deleteMessages: (ids, permanently) => mail.deleteMessages(ids, permanently),
    moveMessages: (ids, folderId) => mail.moveMessages(ids, folderId),
    markAllRead: (view) => mail.markAllRead(view),
    sync: (view) => mail.sync(view),
    loadOlder: (view) => mail.loadOlder(view),
    async discover(email) {
      const settings = await discover(email)
      const provider = providerOf(settings.host)
      return { ...settings, signInWith: provider && signIns[provider] ? provider : null }
    },
    addAccount: (input) => mail.addAccount(input),
    async signInWith(provider, email, accountId) {
      try {
        return await mail.signInWith(provider, email, accountId)
      } finally {
        // The browser is in front at this point.
        window?.show()
        window?.focus()
      }
    },
    cancelSignIn: async () => mail.cancelSignIn(),
    updateAccount: (id, input) => mail.updateAccount(id, input),
    async setPreferences(id, change) {
      mail.setPreferences(id, change)
      rules.retry()
    },
    async setDefaults(defaults) {
      mail.setDefaults(defaults)
      rules.retry()
    },
    remembered: async () => store.remembered(),
    remember: async (name, value) => store.remember(name, value),
    setCurrentAccount: async (id) => { currentAccount = id },
    contacts: async (accountId) => mail.contacts(accountId),
    saveContact: async (accountId, contact, before) => mail.saveContact(accountId, contact, before),
    shareContact: async (accountId, address, shared) => mail.shareContact(accountId, address, shared),
    removeContact: async (accountId, address) => mail.removeContact(accountId, address),
    async compose(kind: ComposeKind, messageId, to) {
      openComposer({
        compose: kind, ...(messageId !== undefined && { message: String(messageId) }),
        ...(to && { account: String(to.accountId), to: `${addressLine([to.contact])}, ` })
      })
    },
    replySource: (messageId) => mail.replySource(messageId),
    send: (message, draft) => mail.send(message, draft),
    drafts: async () => mail.drafts().filter((d) => !composers.has(d.id)),
    continueDraft: async (id) => openComposer({ compose: 'draft' }, id),
    loadDraft: (id, messageId) => mail.loadDraft(id, messageId),
    keepDraft: async (draft, files) => mail.keepDraft(draft, files),
    saveDraft: (draft) => mail.saveDraft(draft),
    discardDraft: async (id) => mail.discardDraft(id),
    orderAccounts: async (ids) => mail.orderAccounts(ids),
    aiSetup: async () => services.setup(),
    async setAi(change) {
      services.change(change)
      rules.retry()
    },
    checkAi: (method, change) => services.check(method, change),
    async signInToAi(method, another) {
      await services.signIn(method, another)
      rules.retry()
      // The browser is in front at this point. For Claude, the sign-in is only starting.
      if (method === 'chatgpt') window?.focus()
    },
    cancelAiSignIn: async () => services.cancelSignIn(),
    signOutOfAi: () => services.signOut(),
    keptSummary: (messageId) => summaries.kept(messageId),
    summarize: (messageId) => summaries.summarize(messageId),
    stopSummary: async (messageId) => summaries.stop(messageId),
    async aiReply(messageId) {
      const draft = randomUUID()
      openComposer({ compose: 'reply', message: String(messageId), ai: '1' }, draft)
      composers.get(draft)?.on('closed', () => replies.stop(draft))
    },
    writeReply: (draftId, request) => replies.write(draftId, request),
    stopReply: async (draftId) => replies.stop(draftId),
    rules: async (accountId) => rules.list(accountId),
    readRule: (accountId, text) => rules.read(accountId, text),
    saveRule: async (accountId, rule) => rules.save(accountId, rule),
    removeRule: async (id) => rules.remove(id),
    orderRules: async (ids) => rules.order(ids),
    tryRule: (accountId, rule, choice) => rules.try(accountId, rule, choice, (progress) => window?.webContents.send('trial', progress)),
    stopTrial: async () => rules.stopTrial(),
    applyRule: (accountId, rule, matches) => rules.applyTo(accountId, rule, matches, (progress) => window?.webContents.send('trial', progress)),
    undoRule: (eventId) => rules.undo(eventId),
    tagRules: async (messageId) => rules.onTags(messageId),
    async exportSettings(password) {
      const file = await transfer.export(password)
      const date = new Date()
      const day = [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((n) => String(n).padStart(2, '0')).join('-')
      const target = await dialog.showSaveDialog(window!, {
        defaultPath: join(app.getPath('documents'), `mail-settings-${day}.mailsettings`), filters: SETTINGS_FILES
      })
      if (target.canceled) return false
      await writeFile(target.filePath, file, { mode: 0o600 })
      return true
    },
    async chooseSettingsFile() {
      const { canceled, filePaths: [path] } = await dialog.showOpenDialog(window!, { properties: ['openFile'], filters: [...SETTINGS_FILES, { name: 'All files', extensions: ['*'] }] })
      if (canceled || !path) return null
      if ((await stat(path)).size > MAX_SETTINGS_FILE) throw new Error('This file has no exported mail settings.')
      settingsFile = await readFile(path, 'utf8')
      return basename(path)
    },
    async importSettings(password) {
      if (settingsFile === null) throw new Error('Choose a file first.')
      const result = await transfer.import(settingsFile, password)
      settingsFile = null
      rules.retry()
      return result
    },
    updateSetup: async () => updates.setup(),
    async setAutoUpdate(auto) {
      updates.setAuto(auto)
      changed()
      if (auto) void updates.look().then(changed)
    },
    async checkUpdate() {
      const result = await updates.check()
      changed()
      return result
    },
    getUpdate: async () => openExternal(DOWNLOAD_PAGE),
    async skipUpdate(version) {
      updates.skip(version)
      changed()
    },
    setAiRules: async (accountId, on) => rules.setAi(accountId, on),
    removeAccount: async (id) => mail.removeAccount(id),
    async saveAttachment(messageId, index) {
      const filename = store.message(messageId)?.attachments[index]?.filename ?? 'attachment'
      const target = await dialog.showSaveDialog(window!, {
        // The name comes from the sender: strip anything that could point to another folder.
        defaultPath: join(app.getPath('downloads'), filename.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_'))
      })
      if (target.canceled) return false
      await writeFile(target.filePath, await mail.attachment(messageId, index))
      return true
    }
  }
  for (const [name, method] of Object.entries(api) as [ApiMethod, (...args: any[]) => Promise<unknown>][]) {
    // Errors travel as values: Electron would otherwise prefix the text with its own.
    ipcMain.handle(name, async (_event, ...args): Promise<Result> => {
      try {
        return { ok: true, value: await method(...args) }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    })
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  let showMain = (): void => {}
  app.on('second-instance', () => {
    showMain()
    if (window?.isMinimized()) window.restore()
    window?.focus()
  })

  void app.whenReady().then(() => {
    // The packaged app brings its own; in development the dock would show Electron's.
    if (!app.isPackaged) app.dock?.setIcon(pngIcon)
    const store = new Store(join(app.getPath('userData'), 'mail.db'))
    const signIns = createSignIns()
    const updateBadge = (): void => showBadge(window, store.inboxUnread())
    const changed = (): void => {
      window?.webContents.send('changed')
      updateBadge()
    }
    const mail = new Mail(store, vault, changed, signIns)
    const services = new Services(store, vault, {
      openBrowser: openExternal,
      ant: [join(process.resourcesPath, 'ant', 'ant.exe'), join(app.getAppPath(), 'vendor', 'ant', 'ant.exe')]
    })
    const summaries = new Summaries(store, services, (id) => mail.message(id), (progress) => window?.webContents.send('summary', progress))
    const replies = new Replies(store, services, (id) => mail.message(id))
    const rules = new Rules(store, mail, services, changed)
    const updates = new Updates(app.getVersion(), join(app.getPath('userData'), 'update.json'))
    const lookForUpdate = (): void => void updates.look().then(changed)
    registerApi(mail, store, signIns, services, summaries, replies, rules, new Transfer(store, vault, mail, services), updates, changed)
    createWindow(updateBadge)
    setTimeout(lookForUpdate, UPDATE_FIRST)
    setInterval(lookForUpdate, UPDATE_INTERVAL)
    mail.checkDue()
    setInterval(() => {
      mail.checkDue()
      void rules.work()
    }, 1000)

    // The main window may have been closed while a message was still being written.
    showMain = () => {
      if (!window) createWindow(updateBadge)
    }
    app.on('activate', showMain)
    app.on('will-quit', () => {
      services.cancelSignIn()
      summaries.close()
      replies.close()
      rules.close()
      mail.close()
    })
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })
}
