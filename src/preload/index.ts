import { contextBridge, ipcRenderer } from 'electron'
import type { ApiMethod, MailApi, Result, SummaryProgress, TrialProgress } from '../shared/types.ts'

const call = (method: ApiMethod) => async (...args: unknown[]) => {
  const result: Result = await ipcRenderer.invoke(method, ...args)
  if (!result.ok) throw new Error(result.error)
  return result.value
}

const methods: ApiMethod[] = [
  'state', 'messages', 'message', 'setSeen', 'setFlagged', 'setTag', 'setTags', 'deleteMessages', 'moveMessages', 'markAllRead', 'sync', 'loadOlder', 'discover',
  'addAccount', 'signInWith', 'cancelSignIn', 'updateAccount', 'setPreferences', 'setDefaults', 'removeAccount', 'saveAttachment',
  'compose', 'replySource', 'send', 'remembered', 'remember', 'setCurrentAccount',
  'contacts', 'saveContact', 'shareContact', 'removeContact', 'orderAccounts',
  'drafts', 'continueDraft', 'loadDraft', 'keepDraft', 'saveDraft', 'discardDraft',
  'aiSetup', 'setAi', 'checkAi', 'signInToAi', 'cancelAiSignIn', 'signOutOfAi', 'keptSummary', 'summarize', 'stopSummary', 'aiReply', 'writeReply', 'stopReply',
  'rules', 'readRule', 'saveRule', 'removeRule', 'orderRules', 'tryRule', 'stopTrial', 'applyRule', 'undoRule', 'tagRules', 'exportSettings', 'chooseSettingsFile', 'importSettings', 'setAiRules',
  'updateSetup', 'setAutoUpdate', 'checkUpdate', 'getUpdate', 'skipUpdate'
]

contextBridge.exposeInMainWorld('mail', {
  ...Object.fromEntries(methods.map((m) => [m, call(m)])),
  onSummary(listener: (progress: SummaryProgress) => void) {
    const handler = (_event: unknown, progress: SummaryProgress) => listener(progress)
    ipcRenderer.on('summary', handler)
    return () => ipcRenderer.off('summary', handler)
  },
  onTrial(listener: (progress: TrialProgress) => void) {
    const handler = (_event: unknown, progress: TrialProgress) => listener(progress)
    ipcRenderer.on('trial', handler)
    return () => ipcRenderer.off('trial', handler)
  },
  onDeleteKey(listener: () => void) {
    const handler = () => listener()
    ipcRenderer.on('delete-key', handler)
    return () => ipcRenderer.off('delete-key', handler)
  },
  onChange(listener: () => void) {
    const handler = () => listener()
    ipcRenderer.on('changed', handler)
    return () => ipcRenderer.off('changed', handler)
  }
} as unknown as MailApi)
