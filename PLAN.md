# Eventgoers Map — Product Plan

## 1. Overview

Eventgoers Map shows technical events that are shared in a private Telegram group, on a live map, inside Telegram.

Members post event links in the group. The system reads each new message, extracts the event's time, location, and registration status from the linked page, and — if the event has not yet ended — places it on a map. Online events (no physical location) have no pin; they are listed in the side panel. Users open the map as a Telegram Mini App from a bot button.

The Mini App has two areas: the **map** and a **side panel**. Clicking a marker lists that location's events in the side panel. Clicking the online icon in the map's top-left corner lists the online events in the side panel.

**Goals**
- Show only *active* events (not yet ended) on a map.
- Show whether registration is open, so users can see at a glance which events they can still join.
- Reflect a new group post on the map within seconds.
- Run at near-zero cost for ~500 users (group has ~450 members) and ~5,000 map views/day.
- Use no paid LLM or per-call paid APIs for extraction.

**Non-goals (for v1)**
- User accounts, logins, or personalization.
- Submitting events through the app (the Telegram group is the only input).
- Editing events through the app (reporting a problem is allowed; see 6).
- Google MyMaps (no programmatic API; replaced by a custom map).

## 2. Architecture (Option A: Bot API webhook)

```
 Telegram group
      │  new message / edited message (webhook, push)
      ▼
 ┌──────────────────────────────────────────┐
 │ Cloudflare Worker: ingest                │
 │  1. verify webhook secret                │
 │  2. respond 200 immediately              │
 │  3. (ctx.waitUntil) process message:     │
 │     extract URLs → fetch page →          │
 │     parse event → geocode → store        │
 └──────────────────────────────────────────┘
      │ writes
      ▼
 ┌──────────────────────────────────────────┐
 │ Storage: Cloudflare D1 (SQLite)          │
 │  - events, event_messages, reports,      │
 │    geocode_cache, processed_urls         │
 └──────────────────────────────────────────┘
      │ reads
      ▼
 ┌──────────────────────────────────────────┐
 │ Cloudflare Worker: API                   │
 │  GET /api/events → active events (JSON)  │
 │  POST /api/events/:id/report             │
 │  short edge cache (~20–30s) on GET       │
 └──────────────────────────────────────────┘
      ▲ polls every ~25s
      │
 ┌──────────────────────────────────────────┐
 │ Mini App (static assets, same Worker)    │
 │  MapLibre GL JS + OSM-based tiles        │
 │  Telegram WebApp SDK                     │
 └──────────────────────────────────────────┘
      ▲ opened via
 Telegram bot ("Open map" Web App button)

 Cron Worker (every 10–15 min): mark expired events inactive;
 refresh registration status for upcoming events
```

### Components

| Component | Tech | Responsibility |
|---|---|---|
| Ingest worker | TypeScript, Cloudflare Workers | Receives Telegram updates, runs the pipeline, handles admin commands |
| API worker | TypeScript, Cloudflare Workers | Serves active events and accepts issue reports |
| Expiry + refresh cron | Cloudflare Cron Trigger | Flags ended events; re-fetches upcoming events to update registration status |
| Storage | Cloudflare D1 | Events, message links, reports, geocode cache, processed URLs |
| Mini App | Static HTML/TS, MapLibre GL JS, Telegram WebApp SDK | Renders the map and side panel |
| Hosting | Same Worker (static assets) | Serves the Mini App's files; the webhook, API, and cron run in the same Worker |
| Bot | Telegram Bot API (BotFather) | Receives group messages, provides the "Open map" button, admin commands |

Language: TypeScript end to end. Workers run JS/TS natively, and the Telegram WebApp SDK is JS.

Deployment: one Cloudflare Worker, `eventgoers-map`, runs the webhook, the API, and the cron, and serves the Mini App as static assets. Cloudflare Pages is not used. The ingest and API boxes above are logical parts of that one Worker.

## 3. Data flow

### 3.1 Ingestion (per Telegram update)
1. Telegram POSTs an `update` to `/telegram/webhook`.
2. Worker checks the `X-Telegram-Bot-Api-Secret-Token` header. Rejects anything else.
3. Worker returns `200 OK` right away and continues in `ctx.waitUntil()`.
4. Handle `message` and `edited_message` only, restricted to the configured group `chat.id`.
5. Extract URLs from `text` and `caption` entities (use `entities` with type `url` / `text_link`, not regex alone).
6. For each URL:
   - Normalize (strip tracking params, resolve redirects up to a limit).
   - Record the link in `event_messages` for this message (see 4), even if the page was already processed.
   - Skip re-parsing if already in `processed_urls` with the same content hash, unless the message was edited.
   - Fetch the page (timeout, size limit, identifiable User-Agent, respect `robots.txt`).
   - Parse the event (see 3.2), including registration status and online detection.
   - If the event has a physical location, geocode it (see 3.3). Online events skip geocoding.
   - Upsert into `events`.
7. On `edited_message`, re-run the pipeline for that message's URLs. Update the event, or delete that message's row in `event_messages` if the URL was removed. If no `event_messages` rows remain, the event is removed.

### 3.2 Event extraction (no LLM)
Try sources in order and keep the first confident result per field:

1. **JSON-LD** `schema.org/Event` (`startDate`, `endDate`, `location`, `name`, `offers`, `eventAttendanceMode`).
2. **Meta tags**: `og:title`, `event:start_time` (where present), `og:description`.
3. **HTML**: `<time datetime="…">` elements near "date"/"when" labels.
4. **Text fallback**: `dateparser` / `chrono-node` on visible text near keywords like "date", "when", "location", "venue".

Rules:
- Store all times in UTC. If a time has no offset, use the venue's timezone (from geocoding) or the group's default timezone.
- An event has an **end time**. If only a start time exists, the event ends **1 day** after it starts.
- If there is no parseable date, the event is **not** shown. It is logged for review.
- If there is no physical location **and** the event is not online, the event is **not** shown. It is logged for review.

**Registration status** (`registration_status`: `open` | `waitlist` | `closed` | `unknown`), first confident match wins:
1. JSON-LD `offers.availability`: `InStock` or `LimitedAvailability` → `open`; `SoldOut` → `closed`.
2. Page text or button labels: "join waitlist", "waitlist" → `waitlist`; "sold out", "registration closed", "registrations are closed" → `closed`; "register", "RSVP", "get tickets" → `open`.
3. A registration deadline in the past → `closed`.
4. Otherwise → `unknown`. `unknown` counts as **still registering** (see 6), so an uncertain parse never greys out an event.

**Online detection** (`is_online`, `online_platform`):
- JSON-LD `eventAttendanceMode` is `OnlineEventAttendanceMode` (or `MixedEventAttendanceMode`), or `location` is a `VirtualLocation`.
- Or the page links to a known platform: Zoom, Google Meet, Microsoft Teams, Webex, etc.
- `online_platform` is one of `zoom | meet | teams | webex | other`. An online event with no recognised platform uses `other`.
- **Hybrid events** (physical location and online link): shown on the map and also listed under the online icon, with the online link in the event's side-panel entry.

### 3.3 Geocoding
- Provider: Nominatim (OSM), at most 1 request/second, with a descriptive User-Agent.
- Cache every query in `geocode_cache`, keyed by normalized address. Cache misses only.
- Fallback provider for later: Photon or a managed geocoder free tier, behind the same interface.
- Store `lat`, `lng`, `timezone`, and the matched display name.

### 3.4 Active logic
An event is **active** when `now < end_at` and (it has valid coordinates **or** `is_online = 1`). The API returns only active events. The expiry cron sets `is_active = false` after `end_at`.

### 3.5 Serving
- `GET /api/events` returns active events as GeoJSON-like JSON. Each event includes: `id`, `title`, `start_at`, `end_at`, `timezone`, `venue_text`, `lat`, `lng`, `registration_status`, `is_online`, `online_platform`, and `message_url` (link to the latest Telegram message for the event; see 6).
- Edge-cache the response for 20–30 seconds, so the 5,000 daily views mostly hit the cache.
- The Mini App polls the endpoint every ~25 seconds, and pauses polling when the app is in the background.

### 3.6 Retention
- After each ingest run, keep only the **100 most recent events** in the database. "Most recent" means the newest `event_messages.posted_at` for the event.
- Events beyond the 100 are deleted, along with their `event_messages`, `reports`, and `processed_urls` rows. The geocode cache is kept, since it is small.
- **Active events are never deleted**, even if they are older than the 100 most recent (`now < end_at`). In that case the table holds more than 100 rows until those events end.
- **Capacity warning:** when the number of active events reaches **95**, the owner is notified so the 100 cap can be raised. The notice is sent once each time the count crosses 95, not on every run. Delivery: a private bot message to the owner, which requires the owner to send `/start` to the bot once.
- Retention counts every stored event, including expired and hidden ones. Events added from the Mini App rank by their submission time (`submitted_at`).
- **Events without a date** stay active for 30 days after the page was last parsed. **Events with several dates** start at the next upcoming date and stay active until the day after the last one.
- **Events without a location** are treated as online. An event whose location is named but cannot be placed is left out, and the owner gets a private message so they can place it by hand.
- **Pages that are not events** (no JSON-LD `Event` and no `event:start_time` tag) are ignored entirely.
- **Rate-limited pages (HTTP 429)** are queued and retried after 10 minutes, 1 hour, and 6 hours, then dropped. Messages that linked them are attached to the event when a retry succeeds.
- If a deleted link is posted again, it is processed as a new event.

## 4. Data model (D1)

```sql
CREATE TABLE events (
  id                 INTEGER PRIMARY KEY,
  source_url         TEXT NOT NULL UNIQUE,
  title              TEXT,
  description        TEXT,
  start_at           INTEGER,              -- unix seconds, UTC
  end_at             INTEGER,              -- unix seconds, UTC
  venue_text         TEXT,                 -- raw location string; NULL for online-only
  lat                REAL,                 -- NULL for online-only
  lng                REAL,
  timezone           TEXT,
  registration_status TEXT NOT NULL DEFAULT 'unknown',  -- 'open' | 'waitlist' | 'closed' | 'unknown'
  is_online          INTEGER NOT NULL DEFAULT 0,
  online_platform    TEXT,                 -- 'zoom' | 'meet' | 'teams' | 'webex' | 'other' | NULL
  is_active          INTEGER NOT NULL DEFAULT 1,
  is_hidden          INTEGER NOT NULL DEFAULT 0,  -- set by admin via /hide, cleared via /unhide
  submitted_at       INTEGER,              -- set when added from the Mini App; such events have no group message
  extracted_by       TEXT,                 -- 'jsonld' | 'meta' | 'time' | 'text'
  refreshed_at       INTEGER,              -- last time the page was re-fetched
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
);
CREATE INDEX events_active ON events(is_active, end_at);

CREATE TABLE event_messages (
  event_id         INTEGER NOT NULL REFERENCES events(id),
  chat_message_id  INTEGER NOT NULL,       -- Telegram message id in the group
  posted_at        INTEGER NOT NULL,       -- unix seconds, UTC
  PRIMARY KEY (event_id, chat_message_id)
);
-- "Latest message" for an event = the row with the max posted_at.

CREATE TABLE reports (
  id            INTEGER PRIMARY KEY,
  event_id      INTEGER NOT NULL REFERENCES events(id),
  created_at    INTEGER NOT NULL,
  reporter_hash TEXT NOT NULL,             -- salted one-way hash of the Telegram user id
  UNIQUE (event_id, reporter_hash)         -- one report per user per event
);

CREATE TABLE geocode_cache (
  query       TEXT PRIMARY KEY,          -- normalized address
  lat         REAL,
  lng         REAL,
  timezone    TEXT,
  display     TEXT,
  fetched_at  INTEGER NOT NULL
);

CREATE TABLE processed_urls (
  url          TEXT PRIMARY KEY,
  content_hash TEXT,
  status       TEXT NOT NULL,            -- 'ok' | 'no_date' | 'no_location' | 'fetch_error' | 'expired'
  checked_at   INTEGER NOT NULL
);
```

Notes:
- `source_url` is unique, so one page = one event. A repost of the same link adds a row to `event_messages` and does not create a second event.
- `event_messages` lets an event link to the Telegram message that last mentioned it. Links use the group's message ids, so deleted messages are the only ones that can break (see 5).
- `reports` stores no Telegram user ids, only a salted hash used to block duplicate reports.
- The `events` table keeps all event details (title, start/end time, venue, registration status, platform, source link) even though the UI shows only the title. The extra fields are kept for admin tools (`/fix`, `/reports`) and for later features.

## 5. Telegram setup

1. Create the bot with BotFather. Keep the token in a Worker secret, never in the repo.
2. Add the bot to the group as an **admin** (required, so it sees all messages and can run `getChatMember` checks). The group owner can do this.
3. Register the webhook after the first deploy, because Telegram checks that the URL responds. Use the production `workers.dev` URL, not a preview URL, so the address stays stable:
   ```
   setWebhook?url=https://<api-domain>/telegram/webhook&secret_token=<SECRET>&allowed_updates=["message","edited_message"]
   ```
4. Set the bot's menu button (or an inline button) to open the Mini App URL.
5. Mini App opens inside Telegram, so there are no iframe limitations.
6. Message links use the `https://t.me/c/<id>/<message_id>` format. This works only for members of a supergroup, so the group must be a supergroup (normal for private groups that have admins and bots).

Known limitations:
- Bots do not receive messages posted by other bots.
- Bots are not notified of deleted messages. An event whose post is deleted stays until it expires or the owner removes it with `/hide`.

## 6. Mini App (front end)

- Single page, mobile-first, respects Telegram theme colors (`themeParams`).
- Layout: a **map** (MapLibre GL JS) and a **side panel**.
  - On wide screens, the side panel sits beside the map. On narrow (mobile) screens, it is a bottom sheet with the same content.
  - The side panel is empty until the user taps a marker or the online icon. It then shows a close control.

**Map**
- **Marker colors:** a marker is **grey** only when every active event at that location is `waitlist` or `closed`. If at least one event there is `open` or `unknown`, the marker is **blue**. A small legend explains the colors.
- **Marker tap:** opens the side panel with **all active events at that location**, sorted by start time.
- **Shared locations:** events with the same coordinates (rounded to 5 decimals, about 1 m) share one marker. Clustering at low zoom (Milestone 4) stays separate from this.
- **Online icon:** a button in the map's **top-left corner**. Tapping it opens the side panel with all **active online events**, sorted by start time. The icon shows a count badge. Its color follows the same rule as markers (blue if any online event is `open` or `unknown`, grey otherwise).

**Side panel entries**
- Each entry shows **only the event name**. Long names wrap onto multiple lines instead of being cut off, so the full name is always visible.
- Start and end time, venue, registration status, platform, and source link are stored in the database (see 4) but are **not** shown in the side panel.
- Tapping the event **name** opens `message_url` (the latest Telegram message for the event) with `Telegram.WebApp.openTelegramLink()`.
- Hybrid events appear under the marker and under the online icon.
- **Add event:** a button in the footer (inside Telegram only) opens a form for manual entry: title, location (or Online), start, and optional end. It is a fallback for pages the parser can't read. The location is geocoded; an unknown place is refused so the user can refine it. Such events have no group message, so their name is not clickable. They are kept until they expire or are removed. `POST /api/events/manual` checks the Mini App identity (`initData`) and group membership, and allows 20 submissions per user per hour.
- **Reporting an issue:** long-press (about 1.5 s, configurable) on an event name to open a "Report an issue" action. Confirming sends `POST /api/events/:id/report`. A short "Thanks, reported" confirmation is shown. On desktop browsers, the `contextmenu` event opens the same action. No reason is asked in v1.

**General**
- Polling every ~25 seconds. The open side panel refreshes its contents on each poll. Show "updated X seconds ago".
- Calls `Telegram.WebApp.ready()` and `expand()` on load.
- Tiles: Protomaps PMTiles on R2 (free egress), or a free-tier tile provider. Do **not** hotlink public OSM tile servers at this traffic level.
- Works without the Telegram SDK in a normal browser, as a fallback. In that case, message links open in a new tab, and reporting is disabled because it requires a Telegram identity.

### 6.1 Support button ("Buy me a coffee")

Supporters can tip the maintainer through the Ko-fi page at `https://ko-fi.com/yasamanp`.

- A small "Support this map ☕" button sits in the Mini App header or footer.
- On tap, the app calls `Telegram.WebApp.openLink(url)` so the page opens in the system browser. Don't use a plain `<a target="_blank">`, because Telegram handles external links differently inside Mini Apps.
- The URL is a static config value (`SUPPORT_URL = "https://ko-fi.com/yasamanp"`) in the Mini App build, not a secret. Changing it means redeploying the Worker.
- No bot, Worker, or database changes are needed. Payments, receipts, and payouts are handled by the external platform.
- Fallback: if `window.Telegram?.WebApp` is missing (plain browser), open the link with `window.open(url, "_blank", "noopener")`.
- Show the button only in the Mini App footer, not over the map, so it doesn't block markers.
- Track clicks only if needed, and only with an anonymous counter. Don't record user identities.

Open decisions for this feature:
- Final button wording and placement.

Upgrade path: in-app payments with Telegram Stars (`createInvoiceLink` with `XTR`, `openInvoice`, and `pre_checkout_query` handling in the ingest Worker). Only pursue this if supporters should pay without leaving Telegram. See the decisions log.

## 7. Hosting and cost

| Item | Service | Expected cost |
|---|---|---|
| Ingest + API workers | Cloudflare Workers | Paid plan (~$5/mo) for longer CPU time during scraping |
| Database | Cloudflare D1 | Free tier (well within limits) |
| Mini App | Worker static assets (same Worker) | Free |
| Tiles | Protomaps PMTiles on R2 | Free tier likely sufficient |
| Geocoding | Nominatim | Free (rate-limited, cached) |
| Domain | Any registrar | ~$10–15/yr (optional; `*.workers.dev` works) |
| Bot | Telegram | Free |

**Expected total: about $5/month.**

Traffic reasoning: 5,000 map views/day is ~3.5 requests/minute on average. With a 25-second edge cache, most reads never reach the Worker's database. Ingestion volume is one message per event post, a few per day. Registration refresh adds a few page fetches per upcoming event per day, which is still small.

## 8. Operations and admin

- **Admin commands** (bot). Allowed only when the sender is the group owner or an administrator, checked with `getChatMember` on each command. No admin ID list to maintain.
  - `/hide <url|id>` — set `is_hidden`, removing the event from the map and side panel.
  - `/unhide <url|id>` — clear `is_hidden`, putting a hidden event back on the map and side panel. Re-posting a hidden event does not clear the flag.
  - `/reprocess <url>` — re-run extraction.
  - `/fix <id> <field>=<value>` — manual correction (e.g. location, registration status).
  - `/reports` — list events with reports, with counts and links.
- **Logs**: Workers logs for every ingestion step, with `status` per URL.
- **Review queue**: events skipped for `no_date` or `no_location` are visible via an admin-only endpoint.
- **Secrets**: `BOT_TOKEN`, `WEBHOOK_SECRET`, `GROUP_CHAT_ID`, `NOMINATIM_CONTACT`, `REPORT_HASH_SALT` — all as Worker secrets.
- **Backups**: periodic D1 export to R2 (weekly is enough for v1).
- Reports do not hide events automatically in v1. The owner reviews `/reports` and uses `/hide` or `/fix`.

## 9. Security and compliance

- Verify the Telegram webhook secret on every request.
- Only accept updates from the configured group.
- Validate and limit fetched pages: timeout, max response size, allowed content types, no internal/private IP targets (SSRF protection).
- Sanitize all event text before rendering (no raw HTML in the Mini App).
- Respect `robots.txt` and rate-limit per domain. Use an identifiable User-Agent.
- Treat scraped content as untrusted data.
- The manual-event endpoint (`POST /api/events/manual`) validates `initData` the same way, checks group membership with `getChatMember`, and rate-limits per user.
- The report endpoint validates the Telegram `initData` signature on the server, checks group membership with `getChatMember`, rate-limits per user, and rejects duplicate reports (see the `reports` table).
- Store no personal data. Telegram data kept: message ids and the URLs they contain, and a salted hash of a reporter's id for duplicate checks. Sender names and raw user ids are not stored.
- Open question (see 12): `GET /api/events` is public today, so anyone with the Mini App URL can read the group's events.

## 10. Edge cases

| Case | Handling |
|---|---|
| Same link posted twice | Upsert by `source_url`; one map pin; new `event_messages` row |
| Message edited to change link | Re-run pipeline; delete that message's `event_messages` row if the URL is gone; remove the event if no rows remain |
| Page has no date | Not shown; status `no_date` |
| Page has no location and is not online | Not shown; status `no_location`, shown in review queue |
| Online event (no location) | No pin; listed under the online icon |
| Hybrid event (location + online link) | Pin at its location; also listed under the online icon |
| Location with mixed statuses | Blue if any event there is `open` or `unknown`; grey only if all are `waitlist` or `closed` |
| No end time | End = start + 1 day |
| Multi-day event | `end_at` is the last day's end |
| Event fills up or closes after posting | Registration refreshed on the cron schedule (hourly within 7 days of start, daily otherwise); marker turns grey when no open event remains at that location |
| Registration status can't be determined | `unknown`; treated as still registering (blue) |
| Online event with no recognised platform | Generic online icon (`other`) |
| Page is down or blocked | Retry with backoff (3 attempts); status `fetch_error`; keep the last known data |
| Geocoder can't find venue | Keep event, no pin; status `no_location`, shown in review queue |
| Time without timezone | Use venue timezone; fall back to group default |
| Expired event | Cron sets `is_active = false`; removed from API, the map, and the side panel |
| Event post deleted in Telegram | Stays until it expires or the owner runs `/hide` |
| Many reports on one event | Shown in `/reports`; no automatic action in v1 |
| More than 100 events stored | Delete the oldest non-active events by latest post (see 3.6); active events are kept; a re-posted link comes back as a new event |
| 95 or more active events | Owner is notified so the 100 cap can be raised (see 3.6) |

## 11. Roadmap

**Milestone 1 — Ingestion MVP**
- Telegram webhook + secret validation.
- URL extraction from messages; `event_messages` links.
- JSON-LD + meta parsing, including registration status and online detection.
- Nominatim geocoding with cache.
- Store events in D1, with the 100-event retention rule (see 3.6).
- Manual test with a handful of real links (including one online and one waitlisted event).

**Milestone 2 — Map MVP**
- `GET /api/events`.
- Mini App layout: map plus side panel.
- Markers colored by registration status, with legend.
- Marker tap lists the location's active events in the side panel.
- Online icon (top-left) lists online events in the side panel.
- Event names link to the latest Telegram message.
- Bot "Open map" button.
- Polling at 25 s.
- Support button linking to the external tip page (section 6.1).

**Milestone 3 — Reliability** (built, except where noted)
- Expiry cron and registration-status refresh. Built: the cron re-checks upcoming group events (hourly within 7 days of start, daily otherwise) and keeps `is_active` current.
- Parsing fallbacks (`<time>`, visible text). **Not built:** waiting for a decision on how far to go without an LLM.
- Edited-message handling. Built.
- Retries, timeouts, and status tracking. Built (rate-limit queue with backoff).
- Admin commands (`/hide`, `/unhide`, `/reprocess`, `/fix`, `/reports`), authorized with `getChatMember`. Built. `/fix` changes `title`, `registration_status`, or `location` only.
- Issue report endpoint and long-press UI. Built. One report per user per event; the report hides nothing.

**Milestone 4 — Polish**
- Clustering at low zoom, filters (date, free/paid if detectable, hide grey events).
- Timezone display.
- Backups and monitoring.
- Optional: push updates to open Mini Apps via Durable Object WebSocket (replaces polling).

## 12. Open questions

1. Should `GET /api/events` require Telegram login (`initData` from the Mini App), so only group members can see the map? This is recommended for a private group. It conflicts with the shared 25 s edge cache, which can be kept by verifying the request and then serving a cached body.
2. What should the grey state be labeled as in the UI: "Waitlist" and "Registration closed" as separate labels, or one "Not open" label?
3. Should the report threshold trigger an automatic hide (for example, 3 reports), or stay manual in v1?
## 13. Decisions log

| Decision | Choice | Reason |
|---|---|---|
| Ingestion trigger | Bot API webhook | Instant, free, no always-on server |
| Message source | Bot in group (not user session) | Avoids account-flagging risk |
| Extraction | Deterministic parsing, no LLM | Cost and predictability |
| Map | MapLibre GL JS, custom | Google MyMaps has no API |
| Embedding | Telegram Mini App | Iframes can't be embedded in chat |
| Hosting | Cloudflare Workers (with static assets), D1, R2 | Free/cheap, edge-fast, one vendor; Pages dropped because Cloudflare recommends Workers for new projects |
| Language | TypeScript | Workers and WebApp SDK both native |
| Live updates | Polling (v1), WebSocket later | Simple first; upgrade if needed |
| Tipping | Ko-fi page via `openLink` (v1) | No backend or payment code; Stars is a later upgrade |
| UI layout | Map plus side panel; no separate list view | Marker and online-icon taps both fill the same panel |
| Side panel entries | Event name only, wrapped onto multiple lines; other fields stored in the DB | Keeps the UI uncluttered and the full name readable |
| Narrow screens | Side panel becomes a bottom sheet with the same content | Keeps one layout on phones |
| Marker colors | Grey only if every event at the location is waitlisted or closed; otherwise blue | A location stays joinable while any event there is open; unknown counts as open |
| Default event duration | 1 day when no end time | Owner's choice |
| Online events | Listed under a top-left icon in the side panel; no pin | Online events have no location to pin; hybrid events appear in both places |
| Admin authorization | Group owner or admin, checked with `getChatMember` | No ID list to maintain; owner is the only admin for now |
| Message links | Latest message per event, via `event_messages` | Users reach the most recent post about an event |
| Shared locations | One marker per coordinate, listing its events in the side panel | Avoids stacked, unclickable pins |
| Issue reports | Long-press event name, one report per user, no auto-hide | Owner reviews reports manually; avoids abuse by a single user |
| Group size | Private group, ~450 members | Sizing for traffic and access control |
| Undated and multi-date events | Shown on the map; undated ones stay active 30 days, multi-date ones until the last date | Owner's request; a missing date should not hide a real event |
| Locationless events | Treated as online | Owner's request; an event with a location that can't be placed is still left out and the owner is told |
| Add event from the Mini App | Group members enter the event by hand (title, location, dates) without a group message; 20 per user per hour | Fallback for pages the parser can't read; the group check keeps it closed to outsiders |
| Storage retention | Keep the 100 most recent events, by latest post; never delete active events; warn the owner at 95 active events | Keeps D1 bounded without losing upcoming events; the warning lets the owner raise the cap before it matters |
