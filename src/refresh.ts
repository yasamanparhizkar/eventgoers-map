import { recordStatus, storePage } from "./ingest.ts";
import type { Env } from "./types.ts";
import { fetchPage } from "./web.ts";

// Pages re-checked per cron run.
const BATCH_SIZE = 5;
const NEAR_START_S = 7 * 24 * 60 * 60;
const HOURLY_S = 60 * 60;
const DAILY_S = 24 * 60 * 60;

// How often an event's page is re-checked: hourly within 7 days of its start, daily otherwise.
export function refreshIntervalS(startAt: number | null, now: number): number {
  return startAt !== null && startAt - now <= NEAR_START_S ? HOURLY_S : DAILY_S;
}

// Keeps is_active in step with the end time, the hidden flag and the location.
export async function markActive(env: Env, now: number): Promise<void> {
  await env.DB.prepare(
    "UPDATE events SET is_active = (end_at > ? AND is_hidden = 0 AND (lat IS NOT NULL OR is_online = 1))",
  )
    .bind(now)
    .run();
}

// Re-fetches the pages of upcoming group events, so registration status stays current.
// Manually added events have no page to re-check.
export async function refreshDueEvents(env: Env, now: number): Promise<number> {
  const rows = await env.DB.prepare(
    `SELECT source_url FROM events
      WHERE submitted_at IS NULL
        AND source_url NOT LIKE 'manual:%'
        AND end_at > ?
        AND (refreshed_at IS NULL
             OR refreshed_at + CASE WHEN start_at IS NOT NULL AND start_at - ? <= ? THEN ? ELSE ? END <= ?)
      ORDER BY refreshed_at IS NULL DESC, refreshed_at ASC
      LIMIT ?`,
  )
    .bind(now, now, NEAR_START_S, HOURLY_S, DAILY_S, now, BATCH_SIZE)
    .all<{ source_url: string }>();

  for (const row of rows.results) {
    await refreshOne(env, row.source_url, now);
  }
  return rows.results.length;
}

async function refreshOne(env: Env, url: string, now: number): Promise<void> {
  const outcome = await fetchPage(url, new Map());
  if ("error" in outcome) {
    // Keep the event as it is; record the failure and try again at the next interval.
    await recordStatus(env, url, null, outcome.error);
    await env.DB.prepare("UPDATE events SET refreshed_at = ? WHERE source_url = ?").bind(now, url).run();
    return;
  }
  // storePage updates the event and sets refreshed_at. If the page no longer parses, the event is kept.
  const id = await storePage(env, outcome);
  if (id === null) {
    await env.DB.prepare("UPDATE events SET refreshed_at = ? WHERE source_url = ?").bind(now, url).run();
  }
}
