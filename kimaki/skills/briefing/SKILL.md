---
name: briefing
description: Only for Kimaki Discord sessions and their Vocorum peers. Put a Briefing beside this thread: one page that tells the person where things stand (what landed, what failed, what is waiting, what happens next, with pictures) and asks everything you need from them, which they answer in place and send once. Use when the person benefits from several workstreams or decisions brought together in one place: several questions, a batch of screens to approve, a round-up across several lines of work. One agent answering one question or reporting its own status answers in the chat. Not for a single yes/no (use kimaki buttons) or a document to keep (put it in the Workspace as a file).
---
# Briefing

A Briefing gathers what the person needs from you in one place, so nothing gets lost and they
answer everything in one sitting. It reports and asks at once. In Vocorum it opens beside the
thread; the person picks, ticks, writes or skips on each item, then sends everything with one
button, and you get every answer as one turn.

## A strong default, not a cage
Start from this guide, then make the page as easy as you can for what the person must do. Level it
up where that helps: a GIF or a short video of a motion, a before/after wipe, a live toggle, a
slider, another interactive part. Two rules: never worse than this guide, and never a big,
unfriendly departure from it (better, not different for its own sake). For a part the JSON has no
field for, write the Briefing as a page of your own with the Workspace kit (`/kit/v2/kit.css` and
`kit.js`; the JSON goes in `<script type="application/json" data-vk-briefing>`) and add the part
beside it: the answers and the picture viewer still work. Reuse what the kit has before writing your
own, and keep the look the kit's.

## When
The trigger is bringing things together: the person benefits from several lines of work or
decisions gathered in one place. One request, one agent's own status or a single number is not a
trigger; answer those in the chat.
- Two or more decisions for the person, or one decision that needs pictures or context.
- Screens they must approve before something ships.
- A round-up across several lines of work, or after an outage: what happened, what landed, what
  failed.

A single yes or no with no context: `kimaki buttons`.

## Sections, in this order (leave out empty ones)
1. **Needs you** (hint: "clear these and nothing waits on you"): every item that needs an answer,
   easiest first. The answers bar sits right under it.
2. **Fixed and live**: what reached the person, with before and after pictures.
3. **Built, waiting to land**: with before and after, and who lands it.
4. **Bugs** they reported: what was reproduced, the cause, where the fix lives.
5. **Reported, not built yet**.
6. **Backlog or audit** findings, with numbers.
7. **What happens next, by itself**: the `timeline`, a few times and events.

## What the first screen shows
- Put the section that asks first in `sections`. The page keeps your order, and the first screen
  is the heading, the callouts, then that section.
- Put the easiest decision first. One question per item, two lines of explanation at most, two or
  three choices. Pictures go under the choices.
- Stats are optional: at most four, only numbers the person would act on. With something to
  answer they are drawn under the section that asks.
- A stat that is part of a whole ("600 of 1,954") says in `note` what the rest is, or is left
  out. A figure is at most 40 characters; a label and a note at most 120 each.
- A callout is one sentence with a title of a few words; one or two at most, for what is NOT done
  or not verified. They stay above the first question, so every extra line pushes the decision
  down. Never hide a failure below the fold.
- Mark `submit_here` only when the answers bar should follow a section other than the first that
  asks.
- A Briefing with nothing to answer is a report: tiles first, no answers bar.
- To give an already-published Briefing the new layout, publish it again.

## Each item
- **Title**: numbered in Needs you ("1. Colour picker: OK to ship?"), a plain sentence elsewhere.
- **Badge**: its state in two or three words (`screens first`, `your pick`, `needs your hands`,
  `live`, `built, landing`, `reproduced`, `not built`). Tone `accent` to ask, `ok` done, `warn`
  waiting or in progress, `bad` broken or not built.
- **Text**: one or two short paragraphs or bold-led bullets: what it is, what changes for the
  person, the trade-off. Plain words; no ids, hashes or jargon.
- **Pictures**: before and after as a `pair` (before on the left), every picture with a caption
  saying what to look at. Phone screenshots are drawn narrow by themselves.
- **Answer** (Needs you only): `choices` (mark the recommended or go option `primary`; it is
  green), `multi` for "tick all that apply", `free` for words. Every item can be skipped; one left
  untouched is sent as open. Recommend in the text; never pre-select.

## Publish it
Write the Briefing as JSON and publish it with the Workspace tool:

```
kimaki_workspace({op:"put", id:"status", file:"briefing.json", title:"Where things stand", show:true})
```

```json
{
  "title": "Checkout: where things stand",
  "subtitle": "Tap a picture to enlarge. Answer, change or skip each item, then send once.",
  "stats": [{"value": "14", "label": "changes since the last release"}, {"value": "2", "label": "bugs open", "note": "1 reproduced"}],
  "callouts": [{"tone": "warn", "title": "Not verified yet", "text": "The payment step was tested on desktop only."}],
  "sections": [
    {"title": "Needs you", "hint": "clear these and nothing waits on you", "items": [
      {"id": "new-button", "title": "1. New checkout button: OK to ship?", "badge": "screens first",
       "text": ["The button sits under the total and stays in view while scrolling."],
       "choices": [{"label": "Looks right, ship it", "primary": true}, {"label": "I want changes"}],
       "pairs": [[{"path": "shots/before.png", "caption": "Before"}, {"path": "shots/after.png", "caption": "After"}]]},
      {"id": "methods", "title": "2. Which payment methods should show first?", "multi": ["Card", "PayPal", "Apple Pay"], "free": true, "free_hint": "Anything else?"}
    ]},
    {"title": "Fixed and live", "items": [
      {"id": "totals", "title": "Totals round correctly", "badge": "live", "tone": "ok", "text": ["Prices with three decimals now round to the cent."]}
    ]}
  ],
  "timeline": [{"when": "Tonight", "what": "The release with these fixes goes out"}]
}
```

- `id` is stable: publishing the same id again is the next version. One Briefing at a time per
  thread; a new round is the next version, or a new id. Only the newest version can send.
- Pictures: `path` names an image in the session or temp folder; it is put inside the page for
  you at full resolution, so the person can zoom into it and read every detail (one too large to
  carry is made smaller, as large as still fits, 2400 px on its long side where it can; a GIF up to about 6 MB is kept as it
  is, so it keeps moving). Take screenshots at full size: never shrink them yourself. Text and bullets may use `<b>`, `<i>` and `<code>`; anything
  else shows as typed.
- Fields: `title`, `subtitle`, `stats [{value, label, note}]`, `callouts [{tone, title, text}]`,
  `sections [{title, hint, items}]` (`submit_here: true` puts the answers bar under another
  section), `timeline [{when, what}]`. Item: `id`, `title`, `badge`, `tone`, `text [..]`,
  `bullets [..]`, `choices [{label, primary}]`, `multi [labels]`, `free`, `free_hint`,
  `pairs [[{path, caption}, {path, caption}]]`, `pictures [{path, caption}]`. An unknown field or
  a mistake is refused with the reason: fix it and publish again.
- Everything the person may want is on the page: never "see my earlier message".
- In the chat, say in one or two lines what the Briefing holds and that it is beside the thread.
  Do not repeat its content there.

- A Briefing without an answer keeps waiting in what needs the person. When it is answered in the
  chat, replaced or no longer needed, say so:
  `kimaki workspace form <id> --state closed --why "not needed"` (or `--why replaced`).

## The answers
They arrive as one turn: a line per item in words, then

```
Workspace status: answers {"answers":[{"id":"new-button","title":"1. New checkout button: OK to ship?","state":"answered","answer":"Looks right, ship it"},{"id":"methods","title":"2. Which payment methods should show first?","state":"open","answer":null}]}
```

`state` is `answered`, `skipped` or `open`; `answer` joins the choice, the ticked boxes and the
words with " | ". Act on every item, then reply with a short table: item, their answer, what
happens now. A changed answer from a newer version says what it was before.

## Without a Vocorum Workspace
- **No Vocorum hub** (a Discord-only chat): the same `kimaki_workspace` call posts the Briefing in the
  chat instead, as text with its pictures attached, select menus for the choices and boxes, and a
  Send button (or one "Answer here" button that steps through the items). The answers arrive as the
  same one turn.
- **A hub without Briefing yet** (the call is refused with "ask in the chat"): ask in the chat, so
  nothing is lost. Send the report part as one short message (the stat line, what is not done, then
  each section as a few bullets); ask each decision with `kimaki buttons` (one call per decision, up
  to three short options, the go option `:green`), easiest first; for "tick all that apply" or a
  written answer, ask in plain text with the options numbered and accept a reply like "1, 3" or
  their own words.
