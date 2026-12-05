import type { Env } from "./types.ts";

// Public shape of one event, as the Mini App uses it (PLAN.md 3.5).
export interface ApiEvent {
  id: number;
  title: string | null;
  start_at: number | null;
  end_at: number;
  timezone: string | null;
  venue_text: string | null;
  lat: number | null;
  lng: number | null;
  registration_status: string;
  is_online: boolean;
  online_platform: string | null;
  message_url: string | null;
}

interface EventRow {
  id: number;
  title: string | null;
  start_at: number | null;
  end_at: number;
  timezone: string | null;
  venue_text: string | null;
  lat: number | null;
  lng: number | null;
  registration_status: string;
  is_online: number;
  online_platform: string | null;
  latest_message_id: number | null;
}

// Telegram supergroup ids look like -1001234567890; t.me links drop the "-100" prefix.
export function messageLink(groupChatId: string, messageId: number | null): string | null {
  const m = /^-100(\d+)$/.exec(groupChatId);
  if (!m || messageId === null) return null;
  return `https://t.me/c/${m[1]}/${messageId}`;
}

// Active means: not hidden, not yet ended, and either placed on the map or online.
export async function loadActiveEvents(env: Env, now: number): Promise<ApiEvent[]> {
  const result = await env.DB.prepare(
    `SELECT e.id, e.title, e.start_at, e.end_at, e.timezone, e.venue_text, e.lat, e.lng,
            e.registration_status, e.is_online, e.online_platform,
            (SELECT em.chat_message_id FROM event_messages em
              WHERE em.event_id = e.id ORDER BY em.posted_at DESC LIMIT 1) AS latest_message_id
       FROM events e
      WHERE e.is_hidden = 0
        AND e.end_at > ?
        AND (e.is_online = 1 OR (e.lat IS NOT NULL AND e.lng IS NOT NULL))
      ORDER BY e.start_at IS NULL, e.start_at`,
  )
    .bind(now)
    .all<EventRow>();

  return result.results.map((row) => ({
    id: row.id,
    title: row.title,
    start_at: row.start_at,
    end_at: row.end_at,
    timezone: row.timezone,
    venue_text: row.venue_text,
    lat: row.lat,
    lng: row.lng,
    registration_status: row.registration_status,
    is_online: row.is_online === 1,
    online_platform: row.online_platform,
    message_url: messageLink(env.GROUP_CHAT_ID, row.latest_message_id),
  }));
}

const CACHE_SECONDS = 25;

// Serves GET /api/events. Responses are cached at the edge and in the browser for ~25 s.
export async function eventsResponse(request: Request, env: Env, now: number): Promise<Response> {
  const cacheKey = new Request(new URL("/api/events", request.url).toString());
  const cached = await caches.default.match(cacheKey);
  if (cached) return cached;

  const events = await loadActiveEvents(env, now);
  const response = Response.json(
    { generated_at: now, events },
    { headers: { "Cache-Control": `public, max-age=${CACHE_SECONDS}` } },
  );
  await caches.default.put(cacheKey, response.clone());
  return response;
}
