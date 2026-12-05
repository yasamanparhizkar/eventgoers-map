import { geocode } from "./geocode.ts";
import { parseEvent } from "./parse.ts";
import { deleteEvents, enforceRetention } from "./retention.ts";
import { forgetMessage, queueMessage, scheduleRetry, settleQueued } from "./retry-queue.ts";
import { extractUrls, notifyOwner, type TgMessage } from "./telegram.ts";
import type { Env } from "./types.ts";
import { fetchPage, isTransient, normalizeUrl, type FetchOutcome, type PageResult } from "./web.ts";
import { nowSec, sleep } from "./util.ts";

// Runs the ingestion pipeline for one group message (new or edited).
// A new message only changes the map when it links to an event page. An edit also
// removes the events it no longer links to, so deleting the link removes the event.
export async function processMessage(env: Env, msg: TgMessage, edited: boolean): Promise<void> {
  const urls = extractUrls(msg);
  if (urls.length === 0 && !edited) return;

  const robots = new Map<string, string[]>();
  const linked = new Set<number>();
  for (const raw of urls) {
    const id = await ingestUrl(env, raw, msg, edited, robots);
    if (id !== null) linked.add(id);
  }
  if (linked.size === 0 && !edited) return;

  // On edit, drop links from this message to events and waiting pages it no longer mentions.
  if (edited) {
    await pruneLinks(env, msg.message_id, linked);
    await forgetMessage(env, msg.message_id, keysOf(urls));
  }
  await deleteOrphanEvents(env);
  await enforceRetention(env);
}

function keysOf(urls: string[]): string[] {
  return urls.map((u) => normalizeUrl(u)?.toString()).filter((k): k is string => k !== undefined);
}

async function fetchWithRetry(raw: string, robots: Map<string, string[]>): Promise<FetchOutcome> {
  let outcome = await fetchPage(raw, robots);
  for (let attempt = 2; attempt <= 3; attempt++) {
    // Rate limits are not retried now; the retry queue (retry.ts) handles them later.
    if (!("error" in outcome) || !isTransient(outcome.error) || outcome.error === "http_429") break;
    await sleep(1_000 * 2 ** (attempt - 1));
    outcome = await fetchPage(raw, robots);
  }
  return outcome;
}

async function ingestUrl(
  env: Env,
  raw: string,
  msg: TgMessage,
  edited: boolean,
  robots: Map<string, string[]>,
): Promise<number | null> {
  const key = normalizeUrl(raw)?.toString();
  if (!key) return null;

  const outcome = await fetchWithRetry(raw, robots);
  if ("error" in outcome) {
    await recordStatus(env, key, null, outcome.error);
    if (!isTransient(outcome.error)) return null;
    // A temporary failure keeps an existing event, so a network blip never removes it.
    const existing = await eventIdBySource(env, key);
    if (existing !== null) {
      await linkMessage(env, existing, msg);
      return existing;
    }
    // Otherwise the message waits in the retry queue until the page can be fetched.
    if (await scheduleRetry(env, key, nowSec())) await queueMessage(env, key, msg.message_id, msg.date);
    return null;
  }

  const page = outcome;
  const existing = await eventIdBySource(env, page.url);
  const prior = await env.DB.prepare("SELECT content_hash FROM processed_urls WHERE url = ?")
    .bind(page.url)
    .first<{ content_hash: string | null }>();
  const unchanged = existing !== null && !edited && prior?.content_hash === page.hash;
  const id = unchanged ? existing : await storePage(env, page);
  await settleQueued(env, key, id);
  if (id !== null) await linkMessage(env, id, msg);
  return id;
}

// Parses a fetched page and stores it as an event when it qualifies. Returns the event id, or null.
export async function storePage(env: Env, page: PageResult): Promise<number | null> {
  const now = nowSec();
  const event = parseEvent(page.html, env.DEFAULT_TIMEZONE, now);
  if (event === null) {
    await recordStatus(env, page.url, page.hash, "not_event");
    return null;
  }

  let lat: number | null = null;
  let lng: number | null = null;
  if (event.geocodeQuery) {
    const geo = await geocode(env, event.geocodeQuery);
    if (geo) {
      lat = geo.lat;
      lng = geo.lng;
    }
  }
  // An event with no location at all is assumed to be online. One with a location that
  // could not be placed on the map is left out.
  const isOnline = event.isOnline || event.venueText === null;
  if (lat === null && !isOnline) {
    const before = await statusOf(env, page.url);
    await recordStatus(env, page.url, page.hash, "no_location");
    // Tell the owner once, when the event is first left out, so they can place it by hand.
    if (before !== "no_location") await tellOwnerUnplaced(env, event.title, event.venueText, page.url);
    return null;
  }

  const isActive = event.endAt > now && (lat !== null || isOnline) ? 1 : 0;
  await env.DB.prepare(
    `INSERT INTO events (source_url, title, description, start_at, end_at, venue_text, lat, lng, timezone,
                         registration_status, is_online, online_platform, is_active, extracted_by,
                         refreshed_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(source_url) DO UPDATE SET
       title = excluded.title, description = excluded.description,
       start_at = excluded.start_at, end_at = excluded.end_at,
       venue_text = excluded.venue_text, lat = excluded.lat, lng = excluded.lng,
       timezone = excluded.timezone, registration_status = excluded.registration_status,
       is_online = excluded.is_online, online_platform = excluded.online_platform,
       is_active = excluded.is_active, extracted_by = excluded.extracted_by,
       refreshed_at = excluded.refreshed_at, updated_at = excluded.updated_at`,
  )
    .bind(
      page.url,
      event.title ?? page.url,
      event.description,
      event.startAt,
      event.endAt,
      event.venueText,
      lat,
      lng,
      env.DEFAULT_TIMEZONE,
      event.registration,
      isOnline ? 1 : 0,
      event.onlinePlatform,
      isActive,
      event.extractedBy,
      now,
      now,
      now,
    )
    .run();

  await recordStatus(env, page.url, page.hash, "ok");
  return eventIdBySource(env, page.url);
}

export async function statusOf(env: Env, url: string): Promise<string | null> {
  const row = await env.DB.prepare("SELECT status FROM processed_urls WHERE url = ?")
    .bind(url)
    .first<{ status: string }>();
  return row?.status ?? null;
}

async function tellOwnerUnplaced(env: Env, title: string | null, venue: string | null, url: string): Promise<void> {
  const text = `Eventgoers Map left out an event because its location could not be found on the map.\n\n${title ?? url}\nLocation: ${venue ?? "(none)"}\n${url}`;
  try {
    await notifyOwner(env, text);
  } catch (err) {
    console.error("unplaced-event notice failed", err);
  }
}

export async function recordStatus(env: Env, url: string, hash: string | null, status: string): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO processed_urls (url, content_hash, status, checked_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(url) DO UPDATE SET content_hash = excluded.content_hash,
       status = excluded.status, checked_at = excluded.checked_at`,
  )
    .bind(url, hash, status, nowSec())
    .run();
}

export async function eventIdBySource(env: Env, url: string): Promise<number | null> {
  const row = await env.DB.prepare("SELECT id FROM events WHERE source_url = ?").bind(url).first<{ id: number }>();
  return row?.id ?? null;
}

async function linkMessage(env: Env, eventId: number, msg: TgMessage): Promise<void> {
  await env.DB.prepare("INSERT OR IGNORE INTO event_messages (event_id, chat_message_id, posted_at) VALUES (?, ?, ?)")
    .bind(eventId, msg.message_id, msg.date)
    .run();
}

async function pruneLinks(env: Env, messageId: number, keep: Set<number>): Promise<void> {
  const rows = await env.DB.prepare("SELECT event_id FROM event_messages WHERE chat_message_id = ?")
    .bind(messageId)
    .all<{ event_id: number }>();
  for (const r of rows.results) {
    if (!keep.has(r.event_id)) {
      await env.DB.prepare("DELETE FROM event_messages WHERE chat_message_id = ? AND event_id = ?")
        .bind(messageId, r.event_id)
        .run();
    }
  }
}

export async function deleteOrphanEvents(env: Env): Promise<void> {
  const orphans = await env.DB.prepare(
    // Events added from the Mini App have no group message, so they are not orphans.
    "SELECT id, source_url FROM events WHERE submitted_at IS NULL AND id NOT IN (SELECT event_id FROM event_messages)",
  ).all<{ id: number; source_url: string }>();
  await deleteEvents(env, orphans.results);
}
