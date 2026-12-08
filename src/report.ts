import { authorizeMember } from "./auth.ts";
import type { Env } from "./types.ts";

// POST /api/events/:id/report with header "Authorization: tma <initData>".
// One report per user per event. Reports never hide an event; the owner reviews /reports.
export async function handleReport(request: Request, env: Env, eventId: number, now: number): Promise<Response> {
  const auth = await authorizeMember(request, env, now);
  if (!auth.ok) return json({ error: auth.error }, auth.status);

  const event = await env.DB.prepare("SELECT id FROM events WHERE id = ?").bind(eventId).first<{ id: number }>();
  if (!event) return json({ error: "not_found" }, 404);

  const existing = await env.DB.prepare("SELECT id FROM reports WHERE event_id = ? AND reporter_hash = ?")
    .bind(eventId, auth.userHash)
    .first<{ id: number }>();
  if (existing) return json({ ok: true, duplicate: true }, 200);

  await env.DB.prepare("INSERT INTO reports (event_id, created_at, reporter_hash) VALUES (?, ?, ?)")
    .bind(eventId, now, auth.userHash)
    .run();
  return json({ ok: true, duplicate: false }, 200);
}

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
