# gmail-mcpl

Gmail for several agents, as one MCPL server. It holds any number of Google
accounts; each agent ("client") connects with its own token and gets its own
**view** of the accounts it was given: which new mail is pushed to it, which of
that wakes it, and what it may do there.

- **Accounts by alias.** `work`, `personal`, … A message is `work/18c2f0a1b2c3d4e5`
  everywhere: in pushes, lists and tool arguments. An account a client has no
  view on does not exist for it.
- **Topics, decided by a model.** A view's `topic` is a description in plain
  words ("anything about the boat: …"). A model reads each new message and
  decides whether it belongs, so the first mail from a sender nobody listed is
  found too. The only pre-filter is the message's Gmail category.
- **Or a Gmail query.** Instead of a topic a view can have a `scope`, written as
  in the Gmail search box (`label:finance`, `from:…`) and evaluated by Gmail.
  A query only finds the senders and words someone thought of in advance.
- **Short by default.** A push is three lines. A message is shown as its own
  text: HTML converted, the quoted earlier message cut, tracking links
  shortened, embedded images left out. `full: true` shows everything.
- **Unseen is per agent.** What was pushed to an agent and not read yet is kept
  by the server (`gmail_inbox`). Gmail's unread flag is shared with the mailbox
  owner, so reading never changes it.
- **Drafts first.** `gmail_draft` writes into the account's Drafts folder for a
  person to send. `gmail_send` exists, but sends only to recipients listed in
  the view's `sendAllow`, which is empty by default.

Status: **0.2.0.** The test suite runs the watcher and every tool against an
in-memory Gmail (`test/fake.ts`). Against Google (11-19, four accounts in
different Workspaces plus a personal one): sign-in, history, search, categories
and reading work. Labels, drafts and sending have not been tried on a real
mailbox, and no agent has used the server yet.

`category:primary` is sent to Gmail as `category:personal`: on one of the four
mailboxes the first spelling found nothing.

## Tools

| Tool | Grant | |
|---|---|---|
| `gmail_accounts` | read | your accounts, what you may do, what is pushed, what wakes you |
| `gmail_inbox` | read | pushed mail you have not read yet (your own list) |
| `gmail_search` | read | a Gmail query over the whole mailbox; one line per conversation |
| `gmail_read` | read | the conversation of a message; `single`, `all`, `full`, `offset` |
| `gmail_attachment` | read | PDF and text as text (needs `pdftotext`), images as images; `save_to` saves any file type into the agent's own folder |
| `gmail_label` | triage | add / remove labels on a conversation (archive = remove `INBOX`) |
| `gmail_draft` | draft | new message or threaded reply into Drafts; plain text; `attach` adds files from the agent's folders or from mail it can read |
| `gmail_delete_draft` | draft | delete a draft the agent saved itself, for good (Gmail keeps no copy in Trash) |
| `gmail_send` | send | send a saved draft, to `sendAllow` recipients only |

A message the account wrote is marked wherever it is listed: `DRAFT, not sent`
or `sent`. On a draft the agent saved itself, `gmail_read` also shows the draft
handle, so it can be replaced, sent or deleted after the agent lost the handle.
The server keeps each client's own drafts in `state/drafts-<client>.json`; a
draft the mailbox owner or another agent wrote is shown without a handle and
cannot be deleted.

Feature sets: `gmail.read`, `gmail.triage`, `gmail.draft`, `gmail.send`,
`gmail.events`. A client is offered only the ones some view of its grants.

Push tags: `gmail:new-mail`, one of `gmail:wake` / `gmail:quiet`,
`gmail:account:<alias>`, `gmail:category:<primary|updates|promotions|social|forums>`,
`gmail:has-attachment`, `gmail:direct`, `gmail:list`; and `gmail:account-down` /
`gmail:account-up`. The server suggests waking on `gmail:wake` (30 s debounce);
`gmail:quiet` mail waits for the agent's next turn and stays in `gmail_inbox`.

## Setup

Home is `~/.config/gmail-mcpl` (`$GMAIL_MCPL_HOME`), mode 700.

### 1. A Google OAuth client (once)

In the Google Cloud console: a project, **Gmail API** enabled, an OAuth consent
screen, and an OAuth client of type **Desktop app**.

- Accounts of one Google Workspace: make the consent screen **Internal**.
- Personal `@gmail.com` accounts: **External**, and set the publishing status to
  **In production** (unverified is enough for your own accounts; the sign-in
  shows a warning to click through). Left in **Testing**, Google expires every
  sign-in after 7 days, and the account goes down with `invalid_grant`.

```sh
install -d -m 700 ~/.config/gmail-mcpl
install -m 600 /dev/null ~/.config/gmail-mcpl/config.json
```

```json
{
  "oauth": { "clientId": "….apps.googleusercontent.com", "clientSecret": "…" },
  "timeZone": "America/Los_Angeles",
  "clients": {}
}
```

### 2. Sign each account in

```sh
cd gmail-mcpl && npm install && npm run build
node dist/src/index.js auth work              # read, labels, drafts, sending (gmail.modify)
node dist/src/index.js auth personal --readonly   # gmail.readonly: nothing can be changed or sent
```

A browser opens; the refresh token lands in `accounts/<alias>.json` (mode 600).
Google has no "drafts but not sending" permission: above read-only, the
draft-only rule and `sendAllow` are enforced by this server, not by Google.

### 3. Clients and their views

```json
"clients": {
  "bookkeeper": {
    "views": {
      "work":     { "scope": "label:finance OR category:updates", "wake": "label:finance",
                    "grants": ["read", "triage", "draft"] },
      "personal": { "scope": "label:finance" }
    }
  }
}
```

| Field | Default | |
|---|---|---|
| `topic` | none | plain-language topic; a model decides per message. Not together with `scope` |
| `categories` | `["primary", "updates"]` | with `topic`: the Gmail categories whose mail the model is shown at all |
| `scope` | `in:inbox` | instead of `topic`: a Gmail query choosing what is pushed |
| `push` | `true` | `false`: nothing is pushed, the client only searches and reads |
| `wake` | none | `true`: everything pushed is tagged `gmail:wake`; or a Gmail query |

Neither `topic` nor `scope` is a boundary: search and read cover the whole mailbox.

| | | |
|---|---|---|
| `grants` | `["read"]` | `read`, `triage`, `draft`, `send` |
| `sendAllow` | `[]` | `"a@b.com"`, `"@domain.com"` or `"*"`; empty means `gmail_send` refuses everything |

### Files: attaching and saving

```json
"clients": {
  "bosun": {
    "files": { "files": "/Users/YOU/bosun/files", "notes": "/Users/YOU/bosun/notes" },
    "views": { … }
  }
}
```

`files` connects a client's own folders to mail, under the names the agent
knows them by (its workspace mounts). Only inside them does the server read a
file to attach (`attach: ["files/boat/survey.pdf"]`) or write a saved attachment
(`save_to: "files/boat/"`); a path or a link that leads out of the folder is
refused. Without `files` a client can still attach what is already in mail it
can read (`attach: [{id:"work/18c2…", attachment:1}]`). The server reads the
disk, so it has to run on the machine that holds the folders, and a file the
agent wrote is attachable once it is on disk.

A draft replaced without `attach` keeps the files it has. One message, files
included, is at most 25 MB as sent (about 18 MB of files); above 3 MB it goes to
Gmail as an upload instead of inside the JSON request.

```sh
node dist/src/index.js token bookkeeper    # prints the token once; config.json keeps its hash
node dist/src/index.js check               # calls every account, counts what each view matched in 7 days
```

### 4. Run it

Set the three `/Users/YOU/…` paths in `deploy/com.antra.gmail-mcpl.plist` (node,
this folder, the log) to your own first.

```sh
cp deploy/com.antra.gmail-mcpl.plist ~/Library/LaunchAgents/
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.antra.gmail-mcpl.plist
curl -s localhost:7460/health
```

Config changes (clients, views, tokens, a new account) need a restart:
`launchctl kickstart -k gui/$(id -u)/com.antra.gmail-mcpl`. A renewed sign-in of
an existing account does not.

### 5. Give it to an agent

In the agent's `mcpl-servers.agent.json`:

```json
"gmail": { "url": "ws://127.0.0.1:7460/mcpl", "transport": "websocket", "token": "gm_…" }
```

For an agent on another machine, put a TLS front on the listener
(`tailscale serve --bg --https=<port> http://127.0.0.1:7460`) and use the
`wss://` address; hosts refuse to send a token over plain `ws://` to another
machine. Do not use Funnel: this server should not be reachable from outside
the tailnet.

### Topic views need a model

```json
"classifier": { "model": "claude-opus-5-5", "apiKeyFile": "/Users/YOU/.config/gmail-mcpl/anthropic-key" }
```

Without `apiKeyFile` the Anthropic SDK's usual credentials are used
(`ANTHROPIC_API_KEY`, or a profile on disk). One call per new message answers
for every client with a topic on that account. The model is shown the headers,
the attachment names and the first 3000 characters of the text. If it cannot be
reached, the message is asked about again on the next two polls and then pushed
with a "not checked" note rather than dropped.

`node dist/src/index.js try <alias> [days]` runs the topic views over recent
mail and lists what each client would have been pushed. Use it to tune a topic's
wording before relying on it. It makes one model call per message.

## How new mail is found

Every `pollSeconds` (60) the server asks each account for its history since the
last poll: one cheap call, and nothing else when no mail arrived. For new
messages, topic views are decided by the model and `scope` views by running the
query once, restricted to recent mail. A message is asked about on three polls,
in case search had not indexed it or the model could not be reached.

Not pushed: drafts, spam, trash, and mail the account sent (unless it also
arrived in its own inbox). After more than about a week without polling, Gmail
no longer has the history; the server starts again from now and logs it.

## Not built

- HTML drafts.
- A list of the drafts an agent made. A draft is found by reading its
  conversation, or with the search `in:drafts`.
- A view as an access boundary (a client limited to one label). `scope` filters
  pushes only.
- Trash, spam, creating labels.

## Test

```sh
npm test
```
