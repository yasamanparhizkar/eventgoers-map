import { verifyInitData } from "./auth.ts";
import { geocode } from "./geocode.ts";
import { parseDate } from "./parse.ts";
import { isGroupMember } from "./telegram.ts";
import type { Env } from "./types.ts";
import { sha256Hex } from "./util.ts";

// Manually added events (Mini App form), for when automatic parsing fails.
// Submissions per user per hour, so one member can't flood the geocoder.
const HOURLY_LIMIT = 20;
const DAY_SECONDS = 86_400;

export interface ManualEvent {
  title: string;
  location: string | null; // null for online events
  online: boolean;
  start: number; // unix seconds
  end: number;
}

export type Validation = { ok: true; event: ManualEvent } | { ok: false; message: string };

// Checks the form fields. Dates without an offset are read in the event timezone.
export function validateManual(input: Record<string, unknown>, tz: string, now: number): Validation {
  const title = typeof input.title === "string" ? input.title.trim() : "";
  if (title === "" || title.length > 120) return { ok: false, message: "Enter a title (up to 120 characters)." };

  const online = input.online === true;
  const location = typeof input.location === "string" ? input.location.trim() : "";
  if (!online && (location === "" || location.length > 200)) {
    return { ok: false, message: "Enter a location (up to 200 characters), or tick Online." };
  }

  const start = typeof input.start === "string" ? parseDate(input.start, tz) : null;
  if (start === null) return { ok: false, message: "Enter a start date and time." };

  const endText = typeof input.end === "string" ? input.end.trim() : "";
  let end = start + DAY_SECONDS;
  if (endText !== "") {
    const parsedEnd = parseDate(endText, tz);
    if (parsedEnd === null) return { ok: false, message: "The end date and time isn't valid." };
    if (parsedEnd <= start) return { ok: false, message: "The end must be after the start." };
    end = parsedEnd;
  }

  if (end <= now) return { ok: false, message: "That event has already ended." };

  return { ok: true, event: { title, location: online ? null : location, online, start, end } };
}

// POST /api/events/manual with body {title, location, online, start, end} and
// header "Authorization: tma <initData>". Only group members can add events.
export async function handleManualEvent(request: Request, env: Env, now: number): Promise<Response> {
  const initData = (request.headers.get("authorization") ?? "").replace(/^tma /, "");
  const userId = await verifyInitData(initData, env.BOT_TOKEN, now);
  if (userId === null) return json({ error: "unauthorized" }, 401);
  if (!(await isGroupMember(env, userId))) return json({ error: "not_a_member" }, 403);

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const check = validateManual(body ?? {}, env.DEFAULT_TIMEZONE, now);
  if (!check.ok) return json({ error: "invalid", message: check.message }, 400);

  const userHash = await sha256Hex(new TextEncoder().encode(`${env.REPORT_HASH_SALT}:${userId}`));
  if (!(await allowSubmission(env, userHash, now))) {
    return json({ error: "rate_limited", message: "You've added many events this hour. Try again later." }, 429);
  }

  const event = check.event;
  let lat: number | null = null;
  let lng: number | null = null;
  if (event.location !== null) {
    const geo = await geocode(env, event.location);
    if (!geo) {
      return json(
        { error: "no_location", message: "That place wasn't found on the map. Try a more specific address, or tick Online." },
        422,
      );
    }
    lat = geo.lat;
    lng = geo.lng;
  }

  const id = await insertManualEvent(env, event, lat, lng, now);
  return json({ ok: true, eventId: id, title: event.title }, 200);
}

async function insertManualEvent(
  env: Env,
  event: ManualEvent,
  lat: number | null,
  lng: number | null,
  now: number,
): Promise<number> {
  // Manual events have no page, so their source is a random key that never matches a link.
  const sourceKey = `manual:${crypto.randomUUID()}`;
  const isActive = event.end > now && (lat !== null || event.online) ? 1 : 0;
  const row = await env.DB.prepare(
    `INSERT INTO events (source_url, title, start_at, end_at, venue_text, lat, lng, timezone,
                         registration_status, is_online, is_active, extracted_by, refreshed_at,
                         created_at, updated_at, submitted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'unknown', ?, ?, 'manual', ?, ?, ?, ?)
     RETURNING id`,
  )
    .bind(
      sourceKey,
      event.title,
      event.start,
      event.end,
      event.location,
      lat,
      lng,
      env.DEFAULT_TIMEZONE,
      event.online ? 1 : 0,
      isActive,
      now,
      now,
      now,
      now,
    )
    .first<{ id: number }>();
  if (!row) throw new Error("manual event insert returned no id");
  return row.id;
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
