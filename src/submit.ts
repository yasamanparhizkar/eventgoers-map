import { fetchPage, normalizeUrl } from "./web.ts";
import { recordStatus, statusOf, storePage } from "./ingest.ts";
import { isGroupMember } from "./telegram.ts";
import { verifyInitData } from "./auth.ts";
import { sha256Hex } from "./util.ts";
import type { Env } from "./types.ts";

// Submissions per user per hour, so one member can't flood the fetcher.
const HOURLY_LIMIT = 20;

export type SubmitResult =
  | { ok: true; eventId: number; title: string | null }
  | { ok: false; reason: string };

const REASONS: Record<string, string> = {
  not_event: "This page doesn't describe an event.",
  no_location: "The location couldn't be found on the map, so the event was left out.",
  blocked_robots: "The site doesn't allow this page to be read.",
  blocked_host: "That address can't be read.",
  not_html: "That link isn't a web page.",
  timeout: "The page took too long to load. Try again later.",
  net_error: "The page couldn't be reached. Try again later.",
};
export function reasonText(reason: string): string {
  if (REASONS[reason]) return REASONS[reason];
  if (reason.startsWith("http_429")) return "The site is rate limiting us. Try again in a few hours.";
  if (reason.startsWith("http_")) return `The page couldn't be loaded (${reason.slice(5)}).`;
  return "This link couldn't be added.";
}

// Adds one event from a Mini App submission. Unlike group posts, no message links it.
export async function submitUrl(env: Env, url: string, now: number): Promise<SubmitResult> {
  const outcome = await fetchPage(url, new Map());
  if ("error" in outcome) {
    await recordStatus(env, url, null, outcome.error);
    return { ok: false, reason: outcome.error };
  }
  const id = await storePage(env, outcome);
  if (id === null) {
    return { ok: false, reason: (await statusOf(env, outcome.url)) ?? "not_event" };
  }
  // Keep the first submission time; the event stays even though no message links it.
  await env.DB.prepare("UPDATE events SET submitted_at = COALESCE(submitted_at, ?) WHERE id = ?")
    .bind(now, id)
    .run();
  const row = await env.DB.prepare("SELECT title FROM events WHERE id = ?").bind(id).first<{ title: string | null }>();
  return { ok: true, eventId: id, title: row?.title ?? null };
}

// POST /api/submit with body {"url": "..."} and header "Authorization: tma <initData>".
export async function handleSubmit(request: Request, env: Env, now: number): Promise<Response> {
  const initData = (request.headers.get("authorization") ?? "").replace(/^tma /, "");
  const userId = await verifyInitData(initData, env.BOT_TOKEN, now);
  if (userId === null) return json({ error: "unauthorized" }, 401);
  if (!(await isGroupMember(env, userId))) return json({ error: "not_a_member" }, 403);

  const body = (await request.json().catch(() => null)) as { url?: unknown } | null;
  const key = typeof body?.url === "string" ? normalizeUrl(body.url)?.toString() : undefined;
  if (!key) return json({ error: "bad_url", message: "Paste a web link, starting with https://" }, 400);

  const userHash = await sha256Hex(new TextEncoder().encode(`${env.REPORT_HASH_SALT}:${userId}`));
  if (!(await allowSubmission(env, userHash, now))) {
    return json({ error: "rate_limited", message: "You've added many links this hour. Try again later." }, 429);
  }

  const result = await submitUrl(env, key, now);
  if (!result.ok) return json({ error: result.reason, message: reasonText(result.reason) }, 422);
  return json(result, 200);
}

async function allowSubmission(env: Env, userHash: string, now: number): Promise<boolean> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM submissions WHERE user_hash = ? AND created_at > ?")
    .bind(userHash, now - 3600)
    .first<{ n: number }>();
  if ((row?.n ?? 0) >= HOURLY_LIMIT) return false;
  await env.DB.prepare("INSERT INTO submissions (user_hash, created_at) VALUES (?, ?)").bind(userHash, now).run();
  return true;
}

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
