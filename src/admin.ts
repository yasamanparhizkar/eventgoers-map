import { recordStatus, statusOf, storePage } from "./ingest.ts";
import { geocode } from "./geocode.ts";
import { isGroupAdmin, replyInGroup, type TgMessage } from "./telegram.ts";
import type { Env } from "./types.ts";
import { normalizeUrl, fetchPage } from "./web.ts";

const REGISTRATION_VALUES = ["open", "waitlist", "closed", "unknown"];

interface EventRef {
  id: number;
  title: string | null;
  source_url: string;
}

// Admin commands in the group. Only the owner and admins get a reply; anyone else is ignored.
export async function handleAdminCommand(env: Env, msg: TgMessage): Promise<void> {
  if (!msg.from || !(await isGroupAdmin(env, msg.from.id))) return;

  const [rawCommand = "", ...args] = (msg.text ?? "").trim().split(/\s+/);
  const command = rawCommand.toLowerCase().split("@")[0];
  let reply: string;
  switch (command) {
    case "/hide":
      reply = await setHidden(env, args[0], true);
      break;
    case "/unhide":
      reply = await setHidden(env, args[0], false);
      break;
    case "/reports":
      reply = await listReports(env);
      break;
    case "/reprocess":
      reply = await reprocess(env, args[0]);
      break;
    case "/fix":
      reply = await fix(env, args);
      break;
    default:
      reply = "Commands: /hide, /unhide, /reports, /reprocess, /fix";
  }
  await replyInGroup(env, msg.message_id, reply);
}

// Finds an event by id, or by its page link.
async function findEvent(env: Env, ref: string | undefined): Promise<EventRef | null> {
  if (!ref) return null;
  if (/^\d+$/.test(ref)) {
    return env.DB.prepare("SELECT id, title, source_url FROM events WHERE id = ?")
      .bind(Number(ref))
      .first<EventRef>();
  }
  const key = normalizeUrl(ref)?.toString();
  if (!key) return null;
  return env.DB.prepare("SELECT id, title, source_url FROM events WHERE source_url = ?").bind(key).first<EventRef>();
}

async function setHidden(env: Env, ref: string | undefined, hidden: boolean): Promise<string> {
  const command = hidden ? "/hide" : "/unhide";
  if (!ref) return `Usage: ${command} <id or link>`;
  const event = await findEvent(env, ref);
  if (!event) return "No event matches that id or link.";
  await env.DB.prepare("UPDATE events SET is_hidden = ?, updated_at = ? WHERE id = ?")
    .bind(hidden ? 1 : 0, Math.floor(Date.now() / 1000), event.id)
    .run();
  return `${hidden ? "Hidden" : "Shown again"}: #${event.id} ${event.title ?? event.source_url}`;
}

async function listReports(env: Env): Promise<string> {
  const rows = await env.DB.prepare(
    `SELECT e.id, e.title, COUNT(r.id) AS n
       FROM reports r JOIN events e ON e.id = r.event_id
      GROUP BY e.id ORDER BY n DESC LIMIT 20`,
  ).all<{ id: number; title: string | null; n: number }>();
  if (rows.results.length === 0) return "No reports.";
  return rows.results
    .map((r) => `#${r.id} (${r.n} report${r.n === 1 ? "" : "s"}) ${r.title ?? "(untitled)"}`)
    .join("\n");
}

// Re-reads an event's page now. Only events already on the map can be reprocessed.
async function reprocess(env: Env, ref: string | undefined): Promise<string> {
  if (!ref) return "Usage: /reprocess <link>";
  const event = await findEvent(env, ref);
  if (!event) return "That event isn't on the map. Post its link in the group to add it.";
  const outcome = await fetchPage(event.source_url, new Map());
  if ("error" in outcome) {
    await recordStatus(env, event.source_url, null, outcome.error);
    return `Could not read the page: ${outcome.error}`;
  }
  const id = await storePage(env, outcome);
  if (id === null) return `The page no longer describes a placeable event (${await statusOf(env, outcome.url)}).`;
  return `Reprocessed: #${id} ${event.title ?? event.source_url}`;
}

// /fix <id> title=... | registration_status=open|waitlist|closed|unknown | location=...
async function fix(env: Env, args: string[]): Promise<string> {
  const usage = "Usage: /fix <id> title=... | registration_status=open|waitlist|closed|unknown | location=...";
  const id = args[0];
  const assignment = /^(\w+)=(.+)$/.exec(args.slice(1).join(" "));
  if (!id || !/^\d+$/.test(id) || !assignment) return usage;
  const event = await findEvent(env, id);
  if (!event) return "No event with that id.";

  const [, field, rawValue] = assignment;
  const value = rawValue.trim();
  const now = Math.floor(Date.now() / 1000);
  switch (field) {
    case "title":
      if (value.length > 120) return "Titles can be up to 120 characters.";
      await env.DB.prepare("UPDATE events SET title = ?, updated_at = ? WHERE id = ?").bind(value, now, event.id).run();
      return `Updated #${event.id}: title`;
    case "registration_status":
      if (!REGISTRATION_VALUES.includes(value)) return usage;
      await env.DB.prepare("UPDATE events SET registration_status = ?, updated_at = ? WHERE id = ?")
        .bind(value, now, event.id)
        .run();
      return `Updated #${event.id}: registration_status = ${value}`;
    case "location": {
      const geo = await geocode(env, value);
      if (!geo) return `Could not find "${value}" on the map. The event is unchanged.`;
      await env.DB.prepare("UPDATE events SET venue_text = ?, lat = ?, lng = ?, updated_at = ? WHERE id = ?")
        .bind(value, geo.lat, geo.lng, now, event.id)
        .run();
      return `Updated #${event.id}: location`;
    }
    default:
      return usage;
  }
}
