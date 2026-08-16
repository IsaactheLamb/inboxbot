# inboxbot

A Telegram bot that acts as an inbox for stray thoughts, plus a Mini App kanban
board for sorting them. You send the bot anything — a half-formed idea, a task,
a link — and it lands in **Inbox**. When you have a minute, you tap the board
open inside Telegram and drag things into **Next**, **Later** or **Done**.

It can also judge your ideas against your **goals**: tell the bot what you're
actually trying to achieve, run a check from the board, and every note gets
marked as supporting a goal, neutral, or pulling you away from one — so the
shiny new side project gets called what it is before it eats your month.

## Launching the Mini App from a chat

There are four ways Telegram lets you open a Mini App. This project wires up
the first two:

| Method | Where it appears | Set up by |
| --- | --- | --- |
| **Menu button** | The ☰ button beside the message input | `setChatMenuButton`, called on startup in `src/bot.js` |
| **Inline keyboard button** | An "Open board" button under any bot reply | `InlineKeyboard().webApp(...)` on every reply |
| Reply keyboard button | A button on the custom keyboard | not used |
| Direct link | `t.me/<bot>/<shortname>` | configure in @BotFather if you want a shareable link |

The Mini App runs in a webview inside Telegram, so the board opens over the
chat rather than in a browser.

## A caveat worth knowing first

**A bot cannot read your Telegram Saved Messages.** The Bot API only delivers
messages that were sent to the bot itself. So if "my inbox" currently means
Saved Messages, there is no API that lets this — or any bot — pull that history
in. The design here works around it by making the bot chat *be* the inbox:
pin it to the top of your chat list and send thoughts there instead.

If you want your existing notes on the board, the practical routes are:

- **Forward them.** Forwarded messages are captured like any other, so you can
  bulk-forward from Saved Messages a screenful at a time.
- **Bulk import.** Export the chat from Telegram Desktop
  (Settings → Advanced → Export Telegram data, JSON) and insert the messages
  straight into the `notes` table. There is no importer in the repo yet.

## Setup

### 1. Create the bot

Talk to [@BotFather](https://t.me/BotFather): `/newbot`, follow the prompts,
keep the token.

### 2. Configure

```sh
cp .env.example .env   # then fill in BOT_TOKEN and WEBAPP_URL
npm install
```

`WEBAPP_URL` must be **https**. Telegram will not open a plain-http Mini App,
and it rejects self-signed certificates.

### 3. Run

```sh
npm start
```

For local development you need a public https URL pointing at your local port.
Any tunnel works — for example:

```sh
npx localtunnel --port 3000     # or: cloudflared tunnel --url http://localhost:3000
```

Paste the https URL it prints into `WEBAPP_URL` and restart. The menu button is
re-registered on every startup, so the new URL takes effect immediately.

To iterate on the board's CSS and layout in a normal browser, set
`ALLOW_DEV_AUTH=1`. That makes the API skip signature checks and treat every
request as `DEV_USER_ID`. **Never set it in production** — it removes all
authentication.

## How it fits together

```
Telegram ──▶ bot.js      captures messages as notes
                │
                ▼
             db.js       SQLite: one `notes` table
                ▲
                │
Mini App ──▶ server.js   REST API, auth on every request
```

- `src/auth.js` — verifies the `initData` blob Telegram hands the Mini App.
  The check string is every field except `hash`, sorted and newline-joined,
  HMAC'd with a key derived from the bot token. (`signature` stays *in* the
  check string; it is stripped only by the Ed25519 third-party flow, which this
  does not implement.) Stale `initData` is rejected after 24 hours, and the
  comparison is timing-safe.
- Every query is scoped to the `user_id` taken from the verified `initData`, so
  a note id from another user's board returns 404 rather than data.
- `src/db.js` orders cards by a `position` float. A move rewrites one row by
  taking the midpoint between its new neighbours; when repeated halving runs out
  of float precision, the column is renormalized back onto whole numbers.
- The board renders from its own local order rather than the server's positions,
  so a drag looks instant and never waits on the network. A failed request
  refetches and puts the card back.

Columns live in `COLUMNS` in `src/config.js`. Retitling one is free; changing an
`id` needs a migration, since the id is what is stored on each note.

## Board interactions

- **Drag** a card by its grip. Dragging near the left or right edge scrolls the
  board to the neighbouring column.
- **Keyboard**: focus a grip and use the arrow keys — left/right move the card
  between columns, up/down reorder it within one. Focus follows the card, and
  the move is announced to screen readers.
- **Tap** a card (or press Enter on it) to edit its text, move it with the
  column chips, or delete it. Escape closes the sheet and returns focus to the
  card it came from.
- **Filter** with the search box. Moving is disabled while a filter is active —
  with cards hidden, the drop index would not match the real list — so use the
  column chips instead.
- **Add** a note from the board itself with the bar at the bottom.

## Goal alignment

Powered by the Claude API; optional — everything else works without it.

**Setup:** put an `ANTHROPIC_API_KEY` in `.env` (get one at
[console.anthropic.com](https://console.anthropic.com)). Restart. Without a key
the board shows the goals UI but the check reports it isn't configured.

**Defining goals:** the ◎ button on the board opens the goals sheet
(add/remove, up to 10 — fewer, sharper goals judge better), or `/goal <text>`
in chat. `/goals` lists them.

**Checking:** "Check alignment" sends your goals plus every unchecked note to
`claude-opus-5` in one batched request, constrained to a JSON schema
(structured outputs), and stores a verdict per note:

- **supports** — acting on it advances a goal → blue `✓ goal` badge
- **conflicts** — it pulls time or attention away from a goal → red `! off-goal` badge
- **neutral** — unrelated but harmless (most life admin) → no badge, keeps the board quiet

Tap a note to see the one-line reason and which goal it relates to.

**Caching:** each verdict is stored against a hash of the note text plus the
full goal set. Editing a note or changing any goal makes the affected verdicts
stale — they disappear from the board immediately (never showing a judgment
against goals that no longer exist) and only the stale notes are re-evaluated
on the next check. Re-running a check with nothing stale makes no API call.

Batches are capped at 40 notes per request; the client loops until nothing is
stale. Checks run on demand, not on capture, so sending the bot a thought never
costs a token.

## Design notes

The interface follows the `modern-web-design` skill
([freshtechbro/claudedesignskills](https://github.com/freshtechbro/claudedesignskills)),
applied to the parts that fit a Mini App:

- **Tokens** for fluid type (`clamp()`), spacing, motion and elevation, layered
  on top of Telegram's `--tg-theme-*` variables so the board still inherits the
  user's theme rather than imposing its own palette.
- **Micro-interactions** confined to feedback: press states scale to 0.95, cards
  lift on hover, the drag ghost rides on `translate3d` with `will-change` set
  only while a drag is live.
- **Skeleton screens** on first paint instead of an empty frame.
- **Accessibility**: `:focus-visible` rings, 44px minimum touch targets, a
  focus-trapped dialog with Escape and focus restoration, an `aria-live` region
  for moves, and a `prefers-reduced-motion` block that strips animation
  wholesale — none of it carries meaning.
- **`backdrop-filter` used twice** (sheet scrim, toast), the only two surfaces
  with real content behind them, since the skill flags it as expensive on
  mobile.

Deliberately skipped from that skill: scrollytelling, custom cursors, WebGL
backgrounds and 80px+ display type. They target marketing pages, and the same
skill's own guidance — animation with purpose, mobile performance, no scroll
hijacking — argues against them inside a webview whose main gesture is drag.

## Tests

```sh
npm test
```

Covers initData verification (tampering, expiry, a payload carrying
`signature`), capture ordering, cross-column and within-column moves, position
renormalization under repeated moves into the same gap, isolation between two
users, goals CRUD, and the alignment flow with an injected fake evaluator —
verdict storage, cache hits, per-note invalidation on edit, full invalidation
on goal changes, and the unconfigured 503 path. No test touches the real API.

## Deploying

Any host that gives you a persistent disk and an https endpoint works. Point
`DATABASE_PATH` at the persistent volume, set `WEBAPP_URL` to the public origin,
and leave `ALLOW_DEV_AUTH` unset. The bot uses long polling, so no inbound
webhook is needed — only the Mini App's static files and API have to be
reachable from the internet.
