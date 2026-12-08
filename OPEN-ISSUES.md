# Open issues

Status as of 2026-12-07. This lists only items that you have not confirmed as solved. Code changes marked "built, not confirmed" are committed on the local branch `debug/fetch-status-logging` and not yet deployed or merged to `main`.

## Deployment and data

- **Branch not merged or pushed.** All work since commit `44dbb0c` lives on `debug/fetch-status-logging` (local only). Needs review, a merge into `main`, and a push. Pushing may trigger a Cloudflare build if a Workers Builds connection is active. Check first.
- **Not deployed.** Everything from the retry queue onward (labels, undated and multi-date events, online-by-default, owner notices, manual entry form) needs `npx wrangler deploy`.
- **Remote D1 migrations not applied.** `0002_retry_queue.sql` (retry columns and `pending_messages`) and `0003_submissions.sql` (`submitted_at`, `submissions`) must run with `npx wrangler d1 migrations apply eventgoers-db --remote` before the new code runs. Order matters: migrate, then deploy.
- **Secrets not fully confirmed.** `wrangler secret list` showed BOT_TOKEN, GROUP_CHAT_ID, NOMINATIM_CONTACT, and REPORT_HASH_SALT. WEBHOOK_SECRET was cut off in the output, so it has not been confirmed as set.
- **Owner must send `/start` to the bot.** Capacity warnings and the new "location could not be placed" notice both need this. Delivery has not been confirmed.

## Luma links are rate limited (HTTP 429)

- **Root cause not confirmed.** Two Luma links have been stored with `http_429`. The Worker's requests to Luma get 429 with no `cf-mitigated` or `retry-after` header, and the requests exit from Cloudflare's AMS data center. From our own machine, Luma serves the same pages with event data.
- **Retry queue built, outcome unknown.** A 429 is now queued and retried at 10 minutes, 1 hour, and 6 hours, then dropped. The first retry was due at the time of your last check. Whether the retries succeed is not yet confirmed.
- **Article suggestions not applied or tested.** The official Luma API is probably for calendar owners only, so it likely cannot read arbitrary event pages. A custom User-Agent is already set. A static egress IP would need a proxy outside Cloudflare. I could not test from Cloudflare's network because the probe was blocked by the permission check. Decision pending.
- **Disguising the bot to get past the limit was rejected.** Changing the User-Agent to look like a browser would work around a rate limit, which we decided against.

## Parsing and placement

- **Pages with no structured event data are not read.** The ContextPII test page (`https://vectorinstitute.github.io/ContextPII/`) fails: it has no JSON-LD or event meta tags, and its dates are in visible text. A visible-text fallback is planned for Milestone 3. The page also has no structured location, so even with the date change it stays off the map. Options (text fallback, admin `/fix`, LLM) are awaiting your decision.
- **Physical events whose address the geocoder can't find are left out.** You asked to be told; the owner notice is built, but not confirmed. A temporary geocoder outage also drops such events until someone reposts them.
- **Events with a city-only location** (for example "Toronto, ON" from Luma's JSON-LD) geocode to the city centre. Not addressed.
- **Undated events stay active for 30 days after the page was last parsed.** The 30-day value is my choice and has not been confirmed. Reposting an unchanged page does not extend it.
- **Multi-date events** start at the next upcoming date and stay active until the day after the last date. Only JSON-LD dates, sub-event dates, and the `event:start_time` tag count. Dates in visible text are not read. Not confirmed.
- **Events with no location are treated as online.** Built, not confirmed.
- **Pages with no event data are ignored.** Built, not confirmed.

## Map display

- **Street and POI labels.** Labels for streets (from zoom 13) and named points of interest (from zoom 15) were added. Not checked visually. The basemap style is hand-written and its font and layer names have not been verified in a browser.
- **Map not visually checked at all.** Marker colors, the legend, the side panel, the bottom sheet, and the online button are all untested in a browser.
- **Manual events cannot be opened.** Their names are not clickable because there is no group message to link to. Design choice; not confirmed as acceptable.

## Mini App add-event form

- **Built, not confirmed.** The form (title, online checkbox, location, start, end) and `POST /api/events/manual` are in place. Not yet tested end to end in Telegram.
- **Who may add events.** Built as any group member. Not confirmed; the owner may want to restrict it.
- **Rate limit and checks.** 20 per user per hour; identity and membership checks. Tested only with automated tests.
- **Geocoding failure on manual entry** refuses the event and asks for a more specific address. Not confirmed.

## Admin and reports (Milestone 3, not built)

- `/hide`, `/unhide`, `/reprocess`, `/fix`, `/reports`: not implemented.
- Long-press "Report an issue" and the reports endpoint: not implemented.
- Expiry cron and registration-status refresh: not implemented. The cron currently only runs the retry queue.

## Decisions still open (PLAN.md section 12)

- Q1: Whether `/api/events` should require Telegram login. You accepted public events, provided no other sensitive data is public. Needs a recorded decision in the plan.
- Q2: Wording of the grey "not open" label.
- Q3: Threshold for automatic hiding after reports.
- Support button wording and placement (PLAN 6.1).

## Operations

- **Workers Paid plan.** To be upgraded before real deployment.
- **Capacity warning** at 95 active events. The cap is 100. Not confirmed to be delivered.
- **Git hygiene.** Commits follow the small-commit rule. `toronto.pmtiles` is git-ignored and not committed.
