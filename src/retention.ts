import type { Env } from "./types.ts";
import { notifyOwner } from "./telegram.ts";
import { nowSec } from "./util.ts";

// Keep the most recent events (by latest post). Active events are never deleted.
export const RETENTION_CAP = 100;
export const CAPACITY_WARNING_AT = 95;

const BATCH_ROWS = 20;

export interface StoredEvent {
  id: number;
  source_url: string;
}

// Deletes events and their dependent rows. Used for retention and orphan cleanup.
export async function deleteEvents(env: Env, rows: StoredEvent[]): Promise<void> {
  for (let i = 0; i < rows.length; i += BATCH_ROWS) {
    const stmts = rows.slice(i, i + BATCH_ROWS).flatMap((r) => [
      env.DB.prepare("DELETE FROM event_messages WHERE event_id = ?").bind(r.id),
      env.DB.prepare("DELETE FROM reports WHERE event_id = ?").bind(r.id),
      env.DB.prepare("DELETE FROM processed_urls WHERE url = ?").bind(r.source_url),
      env.DB.prepare("DELETE FROM events WHERE id = ?").bind(r.id),
    ]);
    await env.DB.batch(stmts);
  }
}

async function getSetting(env: Env, key: string): Promise<string | null> {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first<{ value: string }>();
  return row?.value ?? null;
}

async function setSetting(env: Env, key: string, value: string): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  )
    .bind(key, value)
    .run();
}

export async function enforceRetention(env: Env): Promise<void> {
  const now = nowSec();

  // Capacity warning: notify the owner once each time the active count reaches the threshold.
  const activeRow = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM events WHERE end_at > ? AND is_hidden = 0 AND (lat IS NOT NULL OR is_online = 1)",
  )
    .bind(now)
    .first<{ n: number }>();
  const activeCount = activeRow?.n ?? 0;
  const warned = (await getSetting(env, "capacity_warned")) === "1";
  if (activeCount >= CAPACITY_WARNING_AT && !warned) {
    try {
      await notifyOwner(
        env,
        `Eventgoers Map: ${activeCount} active events are stored (cap is ${RETENTION_CAP}). Consider raising the cap.`,
      );
      await setSetting(env, "capacity_warned", "1");
    } catch (err) {
      console.error("capacity warning failed", err);
    }
  } else if (activeCount < CAPACITY_WARNING_AT && warned) {
    await setSetting(env, "capacity_warned", "0");
  }

  // Retention: delete non-active events ranked beyond the cap.
  const over = await env.DB.prepare(
    `WITH ranked AS (
       SELECT e.id, e.source_url,
              (e.end_at > ? AND e.is_hidden = 0 AND (e.lat IS NOT NULL OR e.is_online = 1)) AS is_act,
              ROW_NUMBER() OVER (
                ORDER BY COALESCE((SELECT MAX(m.posted_at) FROM event_messages m WHERE m.event_id = e.id), e.submitted_at) DESC
              ) AS rn
       FROM events e
     )
     SELECT id, source_url FROM ranked WHERE rn > ? AND is_act = 0`,
  )
    .bind(now, RETENTION_CAP)
    .all<StoredEvent>();
  await deleteEvents(env, over.results);
}
