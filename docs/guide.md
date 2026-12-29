# Mail++: the full guide

A desktop mail client for several IMAP and POP3 accounts, built with Electron, React and TypeScript. The [front page](../README.md)
has the download and a short overview.

## Where things are kept

Mail, accounts and settings are in `%APPDATA%\Mail`, from before the app was called Mail++. The portable version uses the same folder.
Uninstalling leaves it there.

## New versions

Mail++ asks GitHub once a day whether there is a newer release and says so at the bottom of the sidebar. **Get it** opens the
download page; **Skip** hides that version for good. Nothing is downloaded or installed by itself, and the request says nothing about you or
your mail. Install a new version over the old one: accounts and settings stay. **Settings > New versions** has **Check now** and turns the daily check
off. The code is `src/main/update.ts`.

## Commands

| Command | What it does |
| --- | --- |
| `npm run dev` | Runs the app; restarts or reloads it when the code changes |
| `npm test` | Runs the sync tests against in-memory mail servers |
| `npm run build` | Type-checks and builds into `out/` |
| `npm run ant` | Downloads Anthropic's sign-in tool for Claude (Windows; `dist` does it too) |
| `npm run dist` | Builds for the current platform into `dist/`: on Windows an installer and a portable version |

Requires Node.js 22.18 or newer. Build macOS installers on macOS.

## Google sign-in

Gmail does not accept your normal password from mail apps. For browser sign-in the app needs its own client
from Google, which is free:

1. In the [Google Auth Platform](https://console.cloud.google.com/auth/overview), create a project and choose
   an audience. It decides who can sign in:
   - **Personal**: only the Google account that creates it, with no warnings or expiry. Can't be changed later.
   - **Internal**: everyone in your Google Workspace organization.
   - **External**: up to 100 test users you list. While in "Testing", Google ends each sign-in after 7 days.
     Offering the app to the public requires Google's verification.
2. For External, add the Gmail addresses under **Audience > Test users**.
3. Under **Clients**, create a client of type **Desktop app**.
4. Copy `.env.example` to `.env`, fill in the client ID and secret, and restart `npm run dev`.

Without `.env`, Gmail accounts can still be added with an
[app password](https://myaccount.google.com/apppasswords).

## Microsoft sign-in

Outlook.com, Hotmail, Live, MSN and Microsoft 365 only accept browser sign-in, for which the app needs an ID from Microsoft:

1. In [Microsoft Entra](https://entra.microsoft.com), under **App registrations**, create a registration for **Any Entra ID
   tenant and personal Microsoft accounts**.
2. Add the redirect URI `http://localhost` of the type **Public client/native**. No client secret is needed.
3. Copy the **Application (client) ID** to `MAIN_VITE_MICROSOFT_CLIENT_ID` in `.env` and restart `npm run dev`.

Personal accounts must allow IMAP in Outlook.com first. Work and school accounts may need their administrator's approval.

## How it fits together

- `src/main/connection.ts`: what every account connection can do, whatever its protocol
- `src/main/imap.ts`, `src/main/pop3.ts`: the two kinds of connection and their sync logic
- `src/main/store.ts`: the local SQLite cache (Node's built-in `node:sqlite`, so there are no native modules)
- `src/main/mail.ts`: everything the window can ask for, across accounts
- `src/main/discover.ts`: finds the mail server for an email address (autoconfig, provider database, DNS, then usual names)
- `src/main/smtp.ts`: builds and sends messages
- `src/main/browser-sign-in.ts`: Google and Microsoft sign-in and access tokens
- `src/main/summaries.ts`: writes and keeps summaries, and holds their settings
- `src/main/replies.ts`: writes AI replies
- `src/main/transfer.ts`: exports and imports settings
- `src/main/update.ts`: checks for new versions
- `src/main/ai.ts`: the three services that can write them; `prompts.ts` has what they are sent
- `src/main/services.ts`: their settings, keys and sign-ins; `rules.ts` checks new inbox mail against the rules and acts on it
- `src/main/chatgpt.ts`, `src/main/ant.ts`: the ChatGPT and Claude Console sign-ins
- `src/shared/types.ts`: the API between the window and the main process
- `src/renderer`: the interface

Passwords are encrypted with the operating system's key store. Message HTML is sanitized and shown in a
sandboxed frame without scripts. Remote images are shown, except in the Junk folder. **Settings** has an
option for each, and for how often to check for new mail. An account follows these unless its own settings differ.

Writing opens a window of its own (`Compose.tsx`). The outgoing server is found the first time an account sends, and
can be changed in its settings; it uses the same username and password. A copy goes to the account's Sent folder. POP3
gives no access to that, so there the copy goes to **Sent (this computer)**, a folder that exists only in the app's
database (`src/main/local.ts`). It stays when the account's server is changed, and is deleted with the account.

Each account has its own contacts: the senders of its mail, except Junk, and everyone it writes to. They are suggested
while typing a recipient and can be edited under **Contacts**. The globe next to a contact
shows it in all accounts. They stay on this computer.

Drafts are saved to the account's Drafts folder. While writing, a copy is also kept on this computer every two seconds, in
case the app stops. Drafts stay there when the server can't be reached or the account has no Drafts folder, as with POP3;
the sidebar then lists them under **Local drafts**.

**Move to folder** files mail in another folder of the same account, on the server too.

**Tags** are colored labels. On IMAP servers they are stored as keywords, so other mail programs with tags, such as
Thunderbird, show the same ones for the standard five. Their names and colors stay on this computer. Tags
that a server doesn't accept are kept on this computer only. Gmail's website doesn't show tags.

An open message has its own **Delete** and **Mark as spam** buttons. Marking as spam moves it to the account's Junk
folder, where the button becomes **Not spam** and moves it back to the inbox. Accounts without a Junk folder don't have it.

The **Del** key deletes the selected messages, or else the open one. In the list, a closed conversation is deleted as a whole.

Deleting or moving the open message opens the next one down the list, or the one above at the end.

Deleting moves mail to the account's Trash. Mail that is already there, or in an account without a Trash, is
deleted from the server for good, after a confirmation. "Important" is the standard IMAP flag, a star in Gmail.

POP3 accounts show only the inbox, and what was sent from this app. They have no Trash, so deleting there is always permanent, and which messages
are read, important or tagged is remembered on this computer only. A message removed from the server also disappears here.

The newest 1000 messages of a folder are downloaded when it is first opened (the inbox and Sent right away), and
**Load older messages** gets 100 more at a time. An account's settings can leave its inbox out of the total unread count,
which is shown beside **All inboxes** and on the app's icon.

Replies are grouped by the ids in their `References` and `In-Reply-To` headers, per account and within the folder
being shown. Your own answers are listed there too, as "You", in the inbox, Archive and folders you made. They stay in
Sent: they are only shown beside the mail they belong to, and deleting or moving a closed conversation leaves them alone.

## Rules

Under **Rules**, describe in plain words what should happen to new inbox mail. The AI service turns that into conditions
and actions (tag, mark as important, mark as read, move to a folder or Trash), which you check before saving. When mail arrives, the AI only says which conditions
hold; the app itself does the rest, and the history can undo it. Conditions on senders and exact words (in the subject, the text or either, with separate words for each) need no AI. After trying a rule, **Apply to the matching messages** carries it out on them, saved or not.
AI conditions work once **Let AI read new mail** is on for the account. They see up to 20,000 characters of a message.
A rule for all accounts finds its folder by name in each of them, and leaves mail in the inbox where there is none.
When several rules move a message, the first in the list decides; drag rules by their number to order them.
Words are also found with other endings (“генератор” finds “генератора”), unless they are in quotes. Mail you move back to the inbox is left alone.

## Another computer

**Settings** can export everything that is set up: accounts with their passwords, AI keys, tags, rules, contacts and options. The file is encrypted
(AES-256-GCM, with a key made from your password by scrypt), so it can't be read or changed without that password. **Import settings**, also on
the first screen of a new copy, adds it to what is there. Mail, drafts, summaries and the window's layout stay behind, and so do the ChatGPT and Claude
sign-ins, which work on one computer only. Google and Microsoft accounts need a copy of the app with the same client ID.

## AI

**Summarize** in an open message sends its text, subject, sender and date to a language model, and shows the answer above
the message. **AI reply** sends the same, with your name and address, and opens a reply for you to check, change and send; what you ask it to say or change
is sent too, with the reply so far. The prompts for both can be changed in **Settings**. Apart from the rules above, nothing is sent before you click. Attachments are never sent, and web addresses are cut down to the site, since
they can carry private codes. Under **Settings**, choose the AI service; each account can choose another, or
turn AI off, in its own settings. A service's own settings are shared by all accounts that use it.

| Service | Paid with |
| --- | --- |
| ChatGPT | Your ChatGPT plan, after a browser sign-in, or an OpenAI API key |
| Claude | A Claude Console sign-in (`ant auth login`), or an Anthropic API key. Claude.ai plans can't be used by other apps |
| vLLM server | Your own server, or any with an OpenAI-compatible API |

To sign in to Claude when running from the source on Windows, run `npm run ant` once. Claude Opus 5.6, the recommended
Claude model, requires that Anthropic may keep the data for 30 days; others can be chosen. If you use Claude Code on the same computer and
it says its own login is ending, run `/login` there first. Otherwise it may switch to the Console sign-in and bill it.

Keys and the ChatGPT sign-in are encrypted like passwords. Summaries are kept on this computer with their message.
OpenAI offers ChatGPT plan use to open-source and locally run apps; a paid or hosted app has to ask OpenAI first.
