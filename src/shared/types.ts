import type { Provider } from './providers.ts'
import type { ComposeKind } from './compose.ts'

export type Security = 'tls' | 'starttls' | 'none'

/** IMAP mirrors the server's folders and read marks. POP3 only offers the inbox. */
export type Protocol = 'imap' | 'pop3'

export interface ServerSettings {
  protocol: Protocol
  host: string
  port: number
  security: Security
  username: string
}

/** The SMTP server that sends an account's mail, with the same username and password. */
export interface OutgoingServer {
  host: string
  port: number
  security: Security
}

export interface Discovery extends ServerSettings {
  /** False when nothing answered and the settings are only a guess. */
  found: boolean
  /** Who to sign in with in the browser, if that is possible for this address. */
  signInWith: Provider | null
}

/**
 * What the account forms submit. When adding, an empty name is looked up in the mailbox;
 * when editing, an empty password keeps the saved one.
 */
export interface AccountInput extends ServerSettings {
  name: string
  email: string
  password: string
}

export const MIN_CHECK_SECONDS = 30
export const MAX_CHECK_SECONDS = 86_400

/** The services AI features can use. "vllm" is a server of the person's own. */
export const AI_METHODS = ['chatgpt', 'claude', 'vllm'] as const
export type AiMethod = (typeof AI_METHODS)[number]
export type AiChoice = AiMethod | 'off'
export type SummaryLength = 'brief' | 'standard' | 'detailed'
export const MAX_PROMPT = 8000

/** The same for all accounts, which only choose the service. An empty model means the service's best, and for rules the same one. */
export interface AiSettings {
  length: SummaryLength
  /** Empty for the message's own. */
  language: string
  /** Empty for the app's own. */
  prompt: string
  /** For AI replies. Empty for the app's own. */
  replyPrompt: string
  /** `model` goes with the plan, `keyModel` with the API key. */
  chatgpt: { auth: 'account' | 'key'; model: string; keyModel: string; rulesModel: string; keyRulesModel: string }
  claude: { auth: 'signin' | 'key'; model: string; rulesModel: string }
  vllm: { url: string; model: string; rulesModel: string }
}

export type AiKeys = Partial<Record<AiMethod, string>>

/** Only the keys that change. An empty one is removed. */
export interface AiChange {
  settings: AiSettings
  keys: AiKeys
}

export interface AiModel {
  id: string
  name: string
}

export interface ChatGptStatus {
  signedIn: boolean
  /** The person allowed the app to use their plan. */
  plan: boolean
  who: string
}

export interface AiSetup {
  settings: AiSettings
  /** Which services have a key. The keys themselves stay in the main process. */
  keys: Record<AiMethod, boolean>
  defaultPrompt: string
  defaultReplyPrompt: string
  chatgpt: ChatGptStatus
  claudeSignedIn: boolean
}

export interface AiCheck {
  good: boolean
  text: string
  models: AiModel[]
  /** The model used when none is chosen. */
  standard: string
}

export interface Summary {
  /** Markdown. */
  text: string
  model: string
  note: string
  /** The person's ChatGPT plan paid for it. */
  plan: boolean
  date: number
  /** Asking now would ask something else, as the settings changed. */
  outdated: boolean
}

/** What has been written so far. */
export interface SummaryProgress {
  messageId: number
  text: string
  plan: boolean
}

/** What an AI reply is written from. */
export interface ReplyRequest {
  messageId: number
  /** What the person wants to say or change. May be empty. */
  wish: string
  /** The reply so far, for another version of it. */
  current: string
}

export interface AiReply {
  /** Plain text. */
  text: string
  model: string
  note: string
  /** The person's ChatGPT plan paid for it. */
  plan: boolean
}

/** A folder that a rule moves mail to, in words that also mean something in other accounts. */
export interface MoveTarget {
  /** Such as "\\Trash". That folder then counts, whatever its name. */
  special: string | null
  path: string
  name: string
}

/** What a rule for new inbox mail does. A message must meet all conditions that are filled in. */
export interface RuleInput {
  id: number | null
  /** For every account. */
  shared: boolean
  enabled: boolean
  /** The rule in the person's own words. Only kept for editing it. */
  text: string
  /** A condition that the AI service judges. The others are checked on this computer. */
  about: string
  /** Names or addresses, separated by commas. One is enough. */
  from: string
  /** Words or phrases that the subject or the text has, separated by commas. One is enough. Other endings count too, except in quotes. */
  words: string
  /** The same, for the subject and for the text alone. */
  subjectWords: string
  textWords: string
  /** Ids of the tags to put on. */
  tags: number[]
  important: boolean
  read: boolean
  /** When several rules want to move a message, the first in the list does. Accounts without the folder leave it in the inbox. */
  move: MoveTarget | null
}

export interface Rule extends RuleInput {
  id: number
}

/** A rule as the AI service understood it. `note` tells what it could not do. */
export interface RuleReading extends Pick<RuleInput, 'about' | 'from' | 'words' | 'subjectWords' | 'textWords' | 'tags' | 'important' | 'read' | 'move'> {
  note: string
}

/** How many messages a rule can be tried on at once. */
export const MAX_TRIAL = 50

/** The messages to try a rule on: places in the inbox, 1 being the newest `from` someone, or certain ones. */
export type TrialChoice = { first: number; last: number; from: string } | { ids: number[] }

export interface TrialProgress {
  done: number
  total: number
}

export interface RuleTrial {
  id: number
  subject: string
  from: Address
  date: number
  match: boolean
  reason: string
}

/** Something a rule did. `tags`, `important`, `read` and `moved` are what it changed, not what was so already. */
export interface RuleEvent {
  id: number
  accountId: number
  date: number
  subject: string
  from: Address
  /** The rule's conditions. Empty when the rules couldn't finish with the message, which `reason` then explains. */
  rule: string
  reason: string
  tags: number[]
  important: boolean
  read: boolean
  moved: MoveTarget | null
  undone: boolean
}

export interface RuleList {
  rules: Rule[]
  /** The latest first. */
  events: RuleEvent[]
}

/** How many of the newest messages of each folder are downloaded without asking, and listed at first. */
export const FIRST_MESSAGES = 1000

/** Choices made once for all accounts. Each account can still make its own. */
export interface Defaults {
  /** Loads remote images right away, which lets senders know their message was opened. */
  showImages: boolean
  /** The same for the Junk folder, which `showImages` doesn't cover. */
  showImagesInJunk: boolean
  /** How long to wait between checks for new mail. */
  checkSeconds: number
  /** The service that AI features use. */
  ai: AiChoice
}

/** An account's own choices. Null follows the default, also when that changes later. */
export type OwnChoices = { [K in keyof Defaults]: Defaults[K] | null }

/** What can be changed about an account without signing in again. */
export interface Preferences extends OwnChoices {
  name: string
  /** Null looks it up when a message is sent. */
  outgoing: OutgoingServer | null
  /** Whether unread mail in its inbox is part of the total, also on the app's icon. */
  countUnread: boolean
}

/** `showImages` and the other choices are the ones in effect; `own` tells which are the account's. */
export interface Account extends ServerSettings, Defaults {
  id: number
  name: string
  own: OwnChoices
  outgoing: OutgoingServer | null
  countUnread: boolean
  email: string
  auth: 'password' | Provider
  color: number
  /** Rules may send every new inbox message to the account's AI service. */
  aiRules: boolean
}

export interface Folder {
  id: number
  accountId: number
  path: string
  name: string
  depth: number
  specialUse: string | null
  selectable: boolean
  unread: number
  /** Exists only on this computer, not on the mail server. */
  local: boolean
}

/** A colored label. Messages carry its `keyword`, also on IMAP servers, where other programs see it. */
export interface Tag {
  id: number
  keyword: string
  name: string
  /** Such as "#1e8e3e". */
  color: string
}

/** A tag as edited; a new one has no id yet. */
export interface TagInput {
  id: number | null
  name: string
  color: string
}

export interface AccountStatus {
  syncing: boolean
  error: string | null
}

export interface MailState {
  defaults: Defaults
  accounts: Account[]
  folders: Folder[]
  tags: Tag[]
  status: Record<number, AccountStatus>
  /** Why an account's rules can't run just now. */
  ruleProblems: Record<number, string>
  /** A newer version of the app, when there is one to tell about. */
  update: string | null
}

export interface UpdateSetup {
  current: string
  /** Asks for new versions once a day. */
  auto: boolean
}

export interface UpdateCheck {
  latest: string
  newer: boolean
}

export interface Address {
  name: string
  address: string
}

export interface MessageSummary {
  id: number
  accountId: number
  folderId: number
  /** The same for a message and all replies to it. */
  thread: number
  subject: string
  from: Address
  date: number
  seen: boolean
  flagged: boolean
  /** Those of its tags, along with others the server or another program put there. */
  keywords: string[]
  hasAttachments: boolean
  /** Listed only as part of a conversation in another folder: it is the copy in Sent of what was written there. */
  fromSent?: true
}

export interface Attachment {
  index: number
  filename: string
  size: number
}

export interface MessageDetail extends MessageSummary {
  to: Address[]
  cc: Address[]
  html: string | null
  text: string
  attachments: Attachment[]
}

/** What an answer needs to know about the message it answers. */
export interface ReplySource {
  message: MessageDetail
  /** Where the sender wants answers to go, if they said so. */
  replyTo: Address[]
  messageId: string | null
  references: string[]
}

/** Someone on an account's contact list. The most useful ones come first. */
export interface Contact extends Address {
  /** On the list of every account. Changing or removing it then counts for all of them. */
  shared: boolean
}

export interface OutgoingMessage {
  accountId: number
  /** Recipients as typed, separated by commas. */
  to: string
  cc: string
  bcc: string
  /** Where answers should go. Empty for the account's own address. */
  replyTo: string
  subject: string
  html: string
  text: string
  /** New files, or attachments of a message that is being forwarded. */
  attachments: ({ filename: string; content: Uint8Array } | { messageId: number; index: number; filename: string; size: number })[]
  inReplyTo: string | null
  references: string[]
}

/** A message being written. `id` names its copy on this computer. */
export interface DraftKey {
  id: string
  /** The message in a Drafts folder that it was opened from or last saved as. */
  replaces: number | null
}

export interface Draft extends DraftKey {
  message: OutgoingMessage
}

/** Only for drafts kept on this computer. */
export interface DraftSummary {
  id: string
  accountId: number
  to: string
  subject: string
  date: number
}

export interface SavedDraft {
  replaces: number | null
  /** Not in a Drafts folder on the server. `problem` says why, unless the account has none. */
  local: boolean
  problem: string | null
}

/** 'inbox' is the combined inbox of every account; a number is a folder id. */
export type View = 'inbox' | number

export interface MessageQuery {
  view: View
  search: string
  /** Counts messages, or conversations when `threads` is on. */
  limit: number
  /** Pages by conversation, each complete. Searches and tags always page by message. */
  threads?: boolean
  /** Only messages with this keyword. */
  keyword?: string | null
  /** Only important messages. */
  starred?: boolean
  /** Only unread messages, and those in `keep`, which were read since. */
  unread?: boolean
  keep?: number[]
}

export interface MessagePage {
  messages: MessageSummary[]
  /** More messages exist in the local cache beyond `limit`. */
  more: boolean
}

/** Who put a tag on a message. */
export interface TagRule {
  tagId: number
  /** The rule's place in the list of its account now. Null when it was removed. */
  number: number | null
  /** What the rule asked for, and how the AI saw that in the message. */
  rule: string
  reason: string
}

/** Of the file with exported settings. */
export const MIN_PASSWORD = 8

export interface ImportResult {
  summary: string
  /** What the person still has to do. */
  notes: string[]
}

export interface MailApi {
  state(): Promise<MailState>
  messages(query: MessageQuery): Promise<MessagePage>
  message(id: number): Promise<MessageDetail>
  setSeen(ids: number[], seen: boolean): Promise<void>
  /** Important messages, which mail servers call flagged and Gmail calls starred. */
  setFlagged(ids: number[], flagged: boolean): Promise<void>
  setTag(ids: number[], tagId: number, on: boolean): Promise<void>
  /** Replaces the list of tags. One that is left out disappears from its messages here. */
  setTags(tags: TagInput[]): Promise<void>
  /**
   * Moves messages to their account's Trash. Those already there, or without a Trash to go to, are
   * deleted from the server for good, which is refused unless `permanently` is set.
   */
  deleteMessages(ids: number[], permanently: boolean): Promise<void>
  /** Moves messages to another folder of the account they are in. */
  moveMessages(ids: number[], folderId: number): Promise<void>
  /** Covers the whole folder, including messages that are not downloaded yet. */
  markAllRead(view: View): Promise<void>
  sync(view: View): Promise<void>
  /** Downloads older messages. Resolves to false when the server has no more. */
  loadOlder(view: View): Promise<boolean>
  discover(email: string): Promise<Discovery>
  addAccount(input: AccountInput): Promise<Account>
  /**
   * Opens the provider's sign-in in the browser. Adds the account, or with `accountId`
   * renews the sign-in of an existing one.
   */
  signInWith(provider: Provider, email: string, accountId?: number): Promise<Account>
  cancelSignIn(): Promise<void>
  updateAccount(id: number, input: AccountInput): Promise<void>
  setPreferences(id: number, change: Partial<Preferences>): Promise<void>
  setDefaults(defaults: Defaults): Promise<void>
  removeAccount(id: number): Promise<void>
  /** Puts the accounts in this order. */
  orderAccounts(ids: number[]): Promise<void>
  /** How the window was left, such as collapsed folders and panel widths, by name. */
  remembered(): Promise<Record<string, string>>
  remember(name: string, value: string): Promise<void>
  /** Tells which account new messages should start from. */
  setCurrentAccount(id: number | null): Promise<void>
  /** Opens a window to write in. */
  compose(kind: ComposeKind, messageId?: number, to?: { accountId: number; contact: Address }): Promise<void>
  contacts(accountId: number): Promise<Contact[]>
  /** Adds a contact, or with `before` changes the one with that address. */
  saveContact(accountId: number, contact: Address, before: string | null): Promise<void>
  /** Puts a contact of this account on every account's list, or keeps it for this one. */
  shareContact(accountId: number, address: string, shared: boolean): Promise<void>
  removeContact(accountId: number, address: string): Promise<void>
  replySource(messageId: number): Promise<ReplySource>
  /** Resolves once the mail server took the message, to anything that still went wrong. */
  send(message: OutgoingMessage, draft?: DraftKey): Promise<string[]>
  /** The drafts kept on this computer, without those that are open. */
  drafts(): Promise<DraftSummary[]>
  /** Opens a window for a draft kept on this computer. */
  continueDraft(id: string): Promise<void>
  /** Reads a message from a Drafts folder, or without one the draft kept here as `id`. */
  loadDraft(id: string, messageId: number | null): Promise<Draft>
  /** Keeps a copy here in case the app stops. Without `files`, the attachments stay as they were. */
  keepDraft(draft: Draft, files: boolean): Promise<void>
  /** Saves to the account's Drafts folder, or here when that isn't possible. */
  saveDraft(draft: Draft): Promise<SavedDraft>
  /** Drops the copy kept here. */
  discardDraft(id: string): Promise<void>
  /** Resolves to false when the person cancels the save dialog. */
  saveAttachment(messageId: number, index: number): Promise<boolean>
  aiSetup(): Promise<AiSetup>
  setAi(change: AiChange): Promise<void>
  /** Tries a service with settings that need not be saved yet. */
  checkAi(method: AiMethod, change: AiChange): Promise<AiCheck>
  /** ChatGPT: resolves when the browser is done. Claude: when the sign-in window has opened. */
  signInToAi(method: 'chatgpt' | 'claude', another?: boolean): Promise<void>
  cancelAiSignIn(): Promise<void>
  /** From ChatGPT. Resolves to false when OpenAI couldn't be told. */
  signOutOfAi(): Promise<boolean>
  /** The summary kept for a message, and the one being written. */
  keptSummary(messageId: number): Promise<{ summary: Summary | null; progress: SummaryProgress | null }>
  /** Sends the message to the account's service. Resolves to null when stopped. */
  summarize(messageId: number): Promise<Summary | null>
  stopSummary(messageId: number): Promise<void>
  /** Opens a window with a reply that the account's AI service writes. */
  aiReply(messageId: number): Promise<void>
  /** Writes the text of a reply for the window of this draft. Resolves to null when stopped. */
  writeReply(draftId: string, request: ReplyRequest): Promise<AiReply | null>
  stopReply(draftId: string): Promise<void>
  /** The rules that count for an account, and what they did. */
  rules(accountId: number): Promise<RuleList>
  /** Asks the account's AI service to turn plain words into a rule. */
  readRule(accountId: number, text: string): Promise<RuleReading>
  /** Shared rules count for every account, others for this one. */
  saveRule(accountId: number, rule: RuleInput): Promise<void>
  removeRule(id: number): Promise<void>
  /** Takes the rules of one account, including those for all, in their new order. */
  orderRules(ids: number[]): Promise<void>
  /** Shows which of some inbox messages a rule would match, without changing any. Null when stopped. */
  tryRule(accountId: number, rule: RuleInput, choice: TrialChoice): Promise<RuleTrial[] | null>
  stopTrial(): Promise<void>
  /** Does what the rule says, saved or not, with messages it was tried on. Resolves to the events that changed something. */
  applyRule(accountId: number, rule: RuleInput, matches: Pick<RuleTrial, 'id' | 'reason'>[]): Promise<number[]>
  undoRule(eventId: number): Promise<void>
  /** The rules that put tags on a message. */
  tagRules(messageId: number): Promise<TagRule[]>
  /** Asks where to save everything that is set up here, encrypted. Resolves to false when cancelled. */
  exportSettings(password: string): Promise<boolean>
  /** Asks for an exported file. Resolves to its name, or null when cancelled. */
  chooseSettingsFile(): Promise<string | null>
  /** Takes over the chosen file. */
  importSettings(password: string): Promise<ImportResult>
  /** Allows rules to send new mail to the account's AI service. */
  setAiRules(accountId: number, on: boolean): Promise<void>
  updateSetup(): Promise<UpdateSetup>
  setAutoUpdate(auto: boolean): Promise<void>
  /** Asks for the newest version right away. */
  checkUpdate(): Promise<UpdateCheck>
  /** Opens the download page in the browser. */
  getUpdate(): Promise<void>
  /** Stops telling about this version. */
  skipUpdate(version: string): Promise<void>
  onTrial(listener: (progress: TrialProgress) => void): () => void
  onSummary(listener: (progress: SummaryProgress) => void): () => void
  /** The Delete key was pressed, wherever the focus is: a message's own frame keeps its keys to itself. */
  onDeleteKey(listener: () => void): () => void
  onChange(listener: () => void): () => void
}

export type ApiMethod = Exclude<keyof MailApi, 'onChange' | 'onDeleteKey' | 'onSummary' | 'onTrial'>
export type Result = { ok: true; value: unknown } | { ok: false; error: string }
