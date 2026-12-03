# Eventgoers Map — Product Plan

## 1. Overview

Eventgoers Map shows technical events that are shared in a Telegram group, on a live map, inside Telegram.

Members post event links in the group. The system reads each new message, extracts the event's time and location from the linked page, and — if the event has not yet ended — places it on a map. Users open the map as a Telegram Mini App from a bot button.

**Goals**
- Show only *active* events (not yet ended) on a map.
- Reflect a new group post on the map within seconds.
- Run at near-zero cost for ~500 users and ~5,000 map views/day.
- Use no paid LLM or per-call paid APIs for extraction.

**Non-goals (for v1)**
- User accounts, logins, or personalization.
- Submitting events through the app (the Telegram group is the only input).
- Editing events through the app.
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
 │  - events, geocode_cache, processed_urls │
 └──────────────────────────────────────────┘
      │ reads
      ▼
 ┌──────────────────────────────────────────┐
 │ Cloudflare Worker: API                   │
 │  GET /api/events → active events (JSON)  │
 │  short edge cache (~20–30s)              │
 └──────────────────────────────────────────┘
      ▲ polls every ~25s
      │
 ┌──────────────────────────────────────────┐
 │ Mini App (static site, Cloudflare Pages) │
 │  MapLibre GL JS + OSM-based tiles        │
 │  Telegram WebApp SDK                     │
 └──────────────────────────────────────────┘
      ▲ opened via
 Telegram bot ("Open map" Web App button)

 Cron Worker (every 10–15 min): mark expired events inactive
```

### Components

| Component | Tech | Responsibility |
|---|---|---|
| Ingest worker | TypeScript, Cloudflare Workers | Receives Telegram updates, runs the pipeline |
| API worker | TypeScript, Cloudflare Workers | Serves active events to the Mini App |
| Expiry cron | Cloudflare Cron Trigger | Flags events whose end time has passed |
| Storage | Cloudflare D1 | Events, geocode cache, processed URLs |
| Mini App | Static HTML/TS, MapLibre GL JS, Telegram WebApp SDK | Renders the map and event list |
| Hosting | Cloudflare Pages | Serves the Mini App |
| Bot | Telegram Bot API (BotFather) | Receives group messages, provides the "Open map" button |

Language: TypeScript end to end. Workers run JS/TS natively, and the Telegram WebApp SDK is JS.

## 3. Data flow

### 3.1 Ingestion (per Telegram update)
1. Telegram POSTs an `update` to `/telegram/webhook`.
2. Worker checks the `X-Telegram-Bot-Api-Secret-Token` header. Rejects anything else.
3. Worker returns `200 OK` right away and continues in `ctx.waitUntil()`.
4. Handle `message` and `edited_message` only, restricted to the configured group `chat.id`.
5. Extract URLs from `text` and `caption` entities (use `entities` with type `url` / `text_link`, not regex alone).
6. For each URL:
   - Normalize (strip tracking params, resolve redirects up to a limit).
   - Skip if already in `processed_urls` with the same content hash, unless the message was edited.
   - Fetch the page (timeout, size limit, identifiable User-Agent, respect `robots.txt`).
   - Parse the event (see 3.2).
   - Geocode the location (see 3.3).
   - Upsert into `events`.
7. On `edited_message`, re-run the pipeline for that message's URLs and update or remove the event.

### 3.2 Event extraction (no LLM)
Try sources in order and keep the first confident result per field:

1. **JSON-LD** `schema.org/Event` (`startDate`, `endDate`, `location`, `name`).
2. **Meta tags**: `og:title`, `event:start_time` (where present), `og:description`.
3. **HTML**: `<time datetime="…">` elements near "date"/"when" labels.
4. **Text fallback**: `dateparser` / `chrono-node` on visible text near keywords like "date", "when", "location", "venue".

Rules:
- Store all times in UTC. If a time has no offset, use the venue's timezone (from geocoding) or the group's default timezone.
- An event has an **end time**. If only a start time exists, assume the event ends at a configurable default duration after it starts (e.g. 6 hours for same-day events, 24 hours for multi-day).
- If there is no parseable date, or no location, the event is **not** shown. It is logged for review.

### 3.3 Geocoding
- Provider: Nominatim (OSM), at most 1 request/second, with a descriptive User-Agent.
- Cache every query in `geocode_cache`, keyed by normalized address. Cache misses only.
- Fallback provider for later: Photon or a managed geocoder free tier, behind the same interface.
- Store `lat`, `lng`, `timezone`, and the matched display name.

### 3.4 Active logic
An event is **active** when `now < end_at` and it has valid coordinates. The API returns only active events. The expiry cron sets `is_active = false` after `end_at`.

### 3.5 Serving
- `GET /api/events` returns active events as GeoJSON-like JSON.
- Edge-cache the response for 20–30 seconds, so the 5,000 daily views mostly hit the cache.
- The Mini App polls the endpoint every ~25 seconds, and pauses polling when the app is in the background.

## 4. Data model (D1)

```sql
CREATE TABLE events (
  id            INTEGER PRIMARY KEY,
  source_url    TEXT NOT NULL UNIQUE,
  message_id    INTEGER NOT NULL,        -- Telegram message that posted it
  title         TEXT,
  description   TEXT,
  start_at      INTEGER,                 -- unix seconds, UTC
  end_at        INTEGER,                 -- unix seconds, UTC
  venue_text    TEXT,                    -- raw location string
  lat           REAL,
  lng           REAL,
  timezone      TEXT,
  is_active     INTEGER NOT NULL DEFAULT 1,
  extracted_by  TEXT,                    -- 'jsonld' | 'meta' | 'time' | 'text'
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX events_active ON events(is_active, end_at);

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
- `source_url` is unique, so one page = one event. A repost of the same link updates the existing row.
- Keep the `message_id` so edits and (eventually) deletions can be matched.

## 5. Telegram setup

1. Create the bot with BotFather. Keep the token in a Worker secret, never in the repo.
2. Add the bot to the group as an **admin** (recommended, so it sees all messages) or disable privacy mode with `/setprivacy`.
3. Register the webhook:
   ```
   setWebhook?url=https://<api-domain>/telegram/webhook&secret_token=<SECRET>&allowed_updates=["message","edited_message"]
   ```
4. Set the bot's menu button (or an inline button) to open the Mini App URL.
5. Mini App opens inside Telegram, so there are no iframe limitations.

Known limitations:
- Bots do not receive messages posted by other bots.
- Bots are not notified of deleted messages. An event whose post is deleted stays until it expires or an admin removes it (see Admin tools).

## 6. Mini App (front end)

- Single page, mobile-first, respects Telegram theme colors (`themeParams`).
- Full-screen map (MapLibre GL JS) with:
  - Markers for active events, clustered at low zoom.
  - Popup/bottom sheet with title, start/end time (in the venue's timezone), venue, and a link to the original post/event page.
  - A list view toggle sorted by start time.
- Polling every ~25 seconds. Show "updated X seconds ago".
- Calls `Telegram.WebApp.ready()` and `expand()` on load.
- Tiles: Protomaps PMTiles on R2 (free egress), or a free-tier tile provider. Do **not** hotlink public OSM tile servers at this traffic level.
- Works without the Telegram SDK in a normal browser, as a fallback.

### 6.1 Support button ("Buy me a coffee")

Supporters can tip the maintainer through the Ko-fi page at `https://ko-fi.com/yasamanp`.

- A small "Support this map ☕" button sits in the Mini App header or footer.
- On tap, the app calls `Telegram.WebApp.openLink(url)` so the page opens in the system browser. Don't use a plain `<a target="_blank">`, because Telegram handles external links differently inside Mini Apps.
- The URL is a static config value (`SUPPORT_URL = "https://ko-fi.com/yasamanp"`) in the Mini App build, not a secret. Changing it means redeploying the Pages site.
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
| Mini App | Cloudflare Pages | Free |
| Tiles | Protomaps PMTiles on R2 | Free tier likely sufficient |
| Geocoding | Nominatim | Free (rate-limited, cached) |
| Domain | Any registrar | ~$10–15/yr (optional; `*.pages.dev` works) |
| Bot | Telegram | Free |

**Expected total: about $5/month.**

Traffic reasoning: 5,000 map views/day is ~3.5 requests/minute on average. With a 25-second edge cache, most reads never reach the Worker's database. Ingestion volume is one message per event post, a few per day.

## 8. Operations and admin

- **Admin commands** (bot, restricted to admin user IDs):
  - `/hide <url|id>` — mark an event inactive.
  - `/reprocess <url>` — re-run extraction.
  - `/fix <id> <field>=<value>` — manual correction (e.g. location).
- **Logs**: Workers logs for every ingestion step, with `status` per URL.
- **Review queue**: events skipped for `no_date` or `no_location` are visible via an admin-only endpoint.
- **Secrets**: `BOT_TOKEN`, `WEBHOOK_SECRET`, `ADMIN_IDS`, `GROUP_CHAT_ID`, `NOMINATIM_CONTACT` — all as Worker secrets.
- **Backups**: periodic D1 export to R2 (weekly is enough for v1).

## 9. Security and compliance

- Verify the Telegram webhook secret on every request.
- Only accept updates from the configured group.
- Validate and limit fetched pages: timeout, max response size, allowed content types, no internal/private IP targets (SSRF protection).
- Sanitize all event text before rendering (no raw HTML in the Mini App).
- Respect `robots.txt` and rate-limit per domain. Use an identifiable User-Agent.
- Treat scraped content as untrusted data.
- Store no personal data. The only Telegram data kept is message IDs and the URLs they contain. Sender identities are not stored.

## 10. Edge cases

| Case | Handling |
|---|---|
| Same link posted twice | Upsert by `source_url`; one map pin |
| Message edited to change link | Re-run pipeline; remove old event if the URL is no longer present |
| Page has no date | Not shown; status `no_date` |
| Page has no location (online event) | Option: show in a separate "online" list, not on the map |
| Multi-day event | `end_at` is the last day's end |
| Page changes after posting | Re-fetch periodically for upcoming events (e.g. daily) |
| Page is down or blocked | Retry with backoff (3 attempts); status `fetch_error` |
| Geocoder can't find venue | Keep event, no pin; status `no_location`, shown in review queue |
| Time without timezone | Use venue timezone; fall back to group default |
| Expired event | Cron sets `is_active = false`; removed from API |

## 11. Roadmap

**Milestone 1 — Ingestion MVP**
- Telegram webhook + secret validation.
- URL extraction from messages.
- JSON-LD + meta parsing.
- Nominatim geocoding with cache.
- Store events in D1.
- Manual test with a handful of real links.

**Milestone 2 — Map MVP**
- `GET /api/events`.
- Mini App with MapLibre map, markers, popups.
- Bot "Open map" button.
- Polling at 25 s.
- Support button linking to the external tip page (section 6.1).

**Milestone 3 — Reliability**
- Expiry cron.
- Parsing fallbacks (`<time>`, text).
- Edited-message handling.
- Retries, timeouts, and status tracking.
- Admin commands.

**Milestone 4 — Polish**
- Clustering, list view, filters (date, free/paid if detectable).
- Timezone display.
- Backups and monitoring.
- Optional: push updates to open Mini Apps via Durable Object WebSocket (replaces polling).

## 12. Open questions

1. Is the group public or private? (Affects whether the bot can be added and what link previews look like.)
2. Can the bot be added as an admin in the group?
3. Are online-only events in scope for the map, or a separate list?
4. What is the default event duration when no end time is given?
5. Who are the admins (Telegram user IDs) for moderation?
6. Should users be able to report wrong events from the Mini App?

## 13. Decisions log

| Decision | Choice | Reason |
|---|---|---|
| Ingestion trigger | Bot API webhook | Instant, free, no always-on server |
| Message source | Bot in group (not user session) | Avoids account-flagging risk |
| Extraction | Deterministic parsing, no LLM | Cost and predictability |
| Map | MapLibre GL JS, custom | Google MyMaps has no API |
| Embedding | Telegram Mini App | Iframes can't be embedded in chat |
| Hosting | Cloudflare Workers, D1, Pages | Free/cheap, edge-fast, one vendor |
| Language | TypeScript | Workers and WebApp SDK both native |
| Live updates | Polling (v1), WebSocket later | Simple first; upgrade if needed |
| Tipping | Ko-fi page via `openLink` (v1) | No backend or payment code; Stars is a later upgrade |
