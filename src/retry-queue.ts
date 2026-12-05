import type { Env } from "./types.ts";

// Seconds to wait before each retry of a page that could not be fetched:
// 10 minutes, then 1 hour, then 6 hours. After that the page is dropped from the queue.
export const RETRY_DELAYS_S = [600, 3600, 21600];

// The delay before retry number `attempts`, or null when no retries are left.
export function nextRetryDelay(attempts: number): number | null {
  return RETRY_DELAYS_S[attempts - 1] ?? null;
}

// Records one more failed attempt and schedules the next retry. Returns false when none is left.
export async function scheduleRetry(env: Env, url: string, now: number): Promise<boolean> {
  const row = await env.DB.prepare("SELECT attempts FROM processed_urls WHERE url = ?")
    .bind(url)
    .first<{ attempts: number }>();
  const attempts = (row?.attempts ?? 0) + 1;
  const delay = nextRetryDelay(attempts);
  if (delay === null) {
    await clearRetry(env, url);
    return false;
  }
  await env.DB.prepare("UPDATE processed_urls SET attempts = ?, next_check_at = ? WHERE url = ?")
    .bind(attempts, now + delay, url)
    .run();
  return true;
}

export async function clearRetry(env: Env, url: string): Promise<void> {
  await env.DB.prepare("UPDATE processed_urls SET attempts = 0, next_check_at = NULL WHERE url = ?").bind(url).run();
}

export async function queueMessage(env: Env, url: string, messageId: number, postedAt: number): Promise<void> {
  await env.DB.prepare("INSERT OR IGNORE INTO pending_messages (url, chat_message_id, posted_at) VALUES (?, ?, ?)")
    .bind(url, messageId, postedAt)
    .run();
}

export async function pendingMessages(env: Env, url: string): Promise<{ chat_message_id: number; posted_at: number }[]> {
  const rows = await env.DB.prepare("SELECT chat_message_id, posted_at FROM pending_messages WHERE url = ?")
    .bind(url)
    .all<{ chat_message_id: number; posted_at: number }>();
  return rows.results;
}

// Pages whose retry is due, oldest first.
export async function dueRetries(env: Env, now: number, limit: number): Promise<string[]> {
  const rows = await env.DB.prepare(
    "SELECT url FROM processed_urls WHERE next_check_at IS NOT NULL AND next_check_at <= ? ORDER BY next_check_at LIMIT ?",
  )
    .bind(now, limit)
    .all<{ url: string }>();
  return rows.results.map((r) => r.url);
}

// A page was fetched (or will not be retried): link its waiting messages to the event, then clear the queue.
export async function settleQueued(env: Env, url: string, eventId: number | null): Promise<void> {
  if (eventId !== null) {
    await env.DB.prepare(
      "INSERT OR IGNORE INTO event_messages (event_id, chat_message_id, posted_at) SELECT ?, chat_message_id, posted_at FROM pending_messages WHERE url = ?",
    )
      .bind(eventId, url)
      .run();
  }
  await env.DB.prepare("DELETE FROM pending_messages WHERE url = ?").bind(url).run();
  await clearRetry(env, url);
}

// An edit no longer links the page: drop this message's waiting links to any other page.
export async function forgetMessage(env: Env, messageId: number, keepUrls: string[]): Promise<void> {
  if (keepUrls.length === 0) {
    await env.DB.prepare("DELETE FROM pending_messages WHERE chat_message_id = ?").bind(messageId).run();
    return;
  }
  const marks = keepUrls.map(() => "?").join(", ");
  await env.DB.prepare(`DELETE FROM pending_messages WHERE chat_message_id = ? AND url NOT IN (${marks})`)
    .bind(messageId, ...keepUrls)
    .run();
}
