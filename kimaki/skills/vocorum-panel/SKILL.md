---
name: vocorum-panel
description: Only for Kimaki Discord sessions and their Vocorum peers. Put a page or a document beside this thread in the Vocorum Workspace (a dashboard, table, chart, form, report or data file instead of a wall of chat).
---
# Put a page or a document beside this thread

The Vocorum Workspace opens next to the chat. Use it when a result reads badly as chat text:

- **A page** (one `.html` file you write): a wide or long table, a dashboard, a chart, a comparison, a form, a mockup, a small tool.
- **A document**: a report or brief (`.md`, `.pdf`), data (`.csv`, `.json`), an image, audio or video.

A short answer stays in the chat. Say in one line what you published; do not repeat its content.

```
kimaki_workspace({op:"put", id:"deploy-dash", file:"out/dash.html", title:"Deploy dashboard"})
```

- `id` is yours and stable (1-32 of `a-z 0-9 -`): publishing under the same id again makes its next version. A file that did not change is not sent again, so publish after every edit without counting.
- The file must be inside the session folder or the temp folder.
- `show:true` with a `put`, or `kimaki_workspace({op:"show", id:"deploy-dash"})` for an item already there, asks the person to look. It marks the Workspace button and never opens anything, so keep it for when they must look now: a decision, or the finished result they asked for.
- `bind:true` with a `put` keeps the item in step with its file: every later save is published by itself after ten quiet seconds, also after a restart. Use it for a page you keep rewriting while you work (a status page, a running report), and do not call `put` again for it. A save that holds a secret is not published; the last version stays. `put` with `bind:false` stops it.
- **A web app or dev server you started on this machine:** `kimaki_workspace({op:"site", id:"shop-app", port:5173, title:"Shop app"})` shows it live in the Workspace. Never give a tunnel or `localhost` link instead. The link stays the same for good: after a restart on a new port, publish the same id with the new port. It reaches only the port you name, on this machine.
- **After compaction, or before launching something:** `kimaki_workspace({op:"list"})` lists every page, document and site this machine published, in every thread, with its link and whether a site is running.
- `kimaki_workspace({op:"close", id:"deploy-dash"})` removes the item.
- A session that is also on Discord gets the item there as one message with the file attached, edited in place for each version and deleted on close. Do not upload the file to the chat as well.
- A file or title that holds what looks like a key, token or password is refused whole. Remove the secret (show a masked form) and publish again.
- From a shell: `kimaki workspace put|show|close <id> [file] [--title <t>] [--show] [--bind|--unbind]`, `kimaki workspace site <id> --port <n> [--path /] [--title <t>] [--show]`, `kimaki workspace list`. Pass `--session` only outside the owning agent shell.

## An email you are not sure of

Put the draft beside the thread instead of its text in the chat. It goes out only when the person presses Send, exactly as shown.

```
kimaki workspace put lunch-mail --kind email draft.json
{"mailbox": "work", "to": ["a@example.test"], "subject": "Lunch on Friday", "text": "...", "answers": "<message id, for a reply>", "attachments": ["menu.pdf"], "why": "Not sure of the time"}
```

- The mailbox adds the sign-off and checks the draft; if it refuses, you read why and nothing is shown. `why` says in one line what you are unsure of.
- While the draft waits, other mail to these people is held on this computer. Withdraw it with `kimaki workspace close <id>` when it is no longer needed.
- You get one line with the outcome, or that a change is wanted. `kimaki workspace email-state <id>` says how it stands and what to change; then publish a new version under the same id.
- **Never send it another way**, also not when it was refused or when it is unclear whether it went.
- In the chat say only that an email draft waits: no name, subject or word of it.

## Writing a page

A page runs walled off: **no network at all** (no CDN, no `fetch`, no outside images or fonts), no cookies, no storage. So:

- One self-contained file: inline `<style>` and `<script>`, data inlined as JSON in the page, images as `data:` URLs.
- The hub's starter kit is the one thing a page can load. It gives the app's look, tables, buttons, form fields, cards and charts:

```html
<link rel="stylesheet" href="/kit/v3/kit.css">
<script type="module" src="/kit/v3/kit.js"></script>
<body class="vk"><main class="vk-page vk-stack">…</main>
```

Write the kit's address exactly like that: starting with `/kit/v3/`, never with a host or `https://` in front (the desktop and phone apps load a page through their own address, where only such a path resolves), and never `/kit/latest/`. Chart: `import { vk } from '/kit/v3/kit.js'; vk.chart('#sales', { type: 'bar', labels: ['Mon', 'Tue'], series: [{ name: 'Orders', values: [12, 19] }] })`.

- The person mostly reads it on a phone, 440 px wide: use the kit's own buttons, fields and tables, and give nothing a fixed width.
- **A button that asks you something:** `<button class="vk-btn vk-btn-primary" data-vk-action="approve" data-vk-data='{"plan":"b"}'>Approve</button>`. A press reaches this session as that person's turn, `Workspace <id>: approve {"plan":"b"}`. A form with `data-vk-action` sends its fields. Only the newest version of a page can ask, so act on what it sends and publish the page again with the result.
- `data-vk-message="..."` puts text in the person's message box for them to send; use it for questions, not for decisions.
