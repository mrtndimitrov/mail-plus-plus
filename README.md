# Mail++

A free mail app for Windows that can summarize your email, draft replies and file new mail by rules you write in plain words. All your accounts are in one place, and your mail stays on your PC.

### [⬇ Download Mail++](https://github.com/mrtndimitrov/mail-plus-plus/releases/latest)

![Mail++ with an open message and its summary](docs/images/mail.png)

## What it does

- **All your accounts together:** any number of IMAP and POP3 accounts, with one inbox for all of them. Type your address, and Mail++ looks for the server settings.
- **Everyday mail:** conversations, search, colored tags, important and unread filters, folders, drafts, contacts and a **Mark as spam** button.
- **AI, if you want it:** summaries, replies you check before sending, and rules in plain words, such as "If it's about an invoice, tag it Work". You choose the service: ChatGPT, Claude or your own server, with your own key or sign-in. Everything else works without AI.
- **Move to another PC:** export your accounts and settings to a file encrypted with your password.

![A rule written in plain words](docs/images/rules.png)

![The dark theme](docs/images/dark.png)

## Which accounts work

| Mail | How |
| --- | --- |
| Most providers and company servers | Your address and password, over IMAP or POP3 |
| Gmail | Sign in with Google, or an [app password](https://myaccount.google.com/apppasswords) |
| Outlook.com, Hotmail, Live, MSN and Microsoft 365 | Sign in with Microsoft. For a personal address, first allow IMAP in Outlook.com under **Settings > Mail > Forwarding and IMAP** |

**Google may say it hasn't verified this app.** Google's review of Mail++ isn't finished, and until then it also limits how many people can sign in. If it stops you or you'd rather not continue, choose **Use an app password instead**. App passwords need 2-Step Verification on your Google account.

**POP3 accounts** show only the inbox. What you send from them is kept in **Sent (this computer)**, and that's the only copy: it isn't on the mail server, and removing the account deletes it.

## Install

You need Windows 10 or 11, 64-bit. On the [download page](https://github.com/mrtndimitrov/mail-plus-plus/releases/latest), under **Assets**, pick one:

- **Setup**: installs Mail++.
- **portable**: one file that runs without installing.

**Windows may say "Windows protected your PC".** Mail++ isn't code-signed, so Windows doesn't know who made it. If you downloaded it from this page, click **More info**, then **Run anyway**. The release notes list each file's SHA-256 if you want to check your download.

**Updates:** Mail++ says at the bottom of its sidebar when a new version is out. Install it over the old one; your accounts and settings stay. You can turn this off under **Settings > New versions**.

## Privacy

Mail++ talks to your mail servers directly. We have no server in between and never see your mail or passwords. Mail is kept on your PC, and passwords, keys and sign-ins are encrypted there by Windows.

- **AI:** **Summarize** and **AI reply** send that message's text, subject, sender and date to the service you chose, only when you click. Rules that need AI send new inbox mail, only after you turn on **Let AI read new mail** for the account. Attachments are never sent.
- **Pictures** in messages are loaded from the web, which can tell senders that you opened them. You can turn that off in **Settings**. In the Junk folder it's off from the start.
- **Finding your server:** when you add an account, Mail++ asks your provider and a public provider database about the part of your address after the @.
- **New versions:** once a day Mail++ asks GitHub for the newest version, without sending anything about you.

## Problems and ideas

Tell us under [Issues](https://github.com/mrtndimitrov/mail-plus-plus/issues). Issues are public, so please don't include private mail or passwords.

## More

- [The full guide](docs/guide.md): how everything works, and how to run and build it from the source.
- The source is free to use and change under the [ISC licence](LICENSE).
