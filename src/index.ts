import { eventsResponse } from "./api.ts";
import { handleAdminCommand } from "./admin.ts";
import { processMessage } from "./ingest.ts";
import { refreshDueEvents, markActive } from "./refresh.ts";
import { retryDueUrls } from "./retry.ts";
import { handleManualEvent } from "./manual-event.ts";
import { handleReport } from "./report.ts";
import { TILES_PATH, tilesResponse } from "./tiles.ts";
import { extractUrls, type TgUpdate } from "./telegram.ts";
import type { Env } from "./types.ts";
import { nowSec, safeEqual } from "./util.ts";

async function handleWebhook(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const token = request.headers.get("X-Telegram-Bot-Api-Secret-Token") ?? "";
  if (!safeEqual(token, env.WEBHOOK_SECRET)) return new Response("Unauthorized", { status: 401 });

  let update: TgUpdate;
  try {
    update = (await request.json()) as TgUpdate;
  } catch {
    return new Response("Bad request", { status: 400 });
  }

  const edited = update.edited_message !== undefined;
  const msg = update.edited_message ?? update.message;
  // Only the configured group is processed. Anything else is acknowledged and ignored.
  if (!msg || String(msg.chat.id) !== env.GROUP_CHAT_ID) return new Response("ignored");

  // Commands (messages starting with "/") are handled by the admin code, never parsed as links.
  if (msg.text?.trimStart().startsWith("/")) {
    if (!edited) {
      ctx.waitUntil(
        handleAdminCommand(env, msg).catch((err) => console.error("admin command failed", err)),
      );
    }
    return new Response("ok");
  }

  // Respond right away; the pipeline runs after the response is sent.
  ctx.waitUntil(
    processMessage(env, msg, edited).catch((err) => console.error("ingest failed", extractUrls(msg), err)),
  );
  return new Response("ok");
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/telegram/webhook") {
      return handleWebhook(request, env, ctx);
    }
    if (request.method === "GET" && url.pathname === "/api/events") {
      return eventsResponse(request, env, nowSec());
    }
    const report = /^\/api\/events\/(\d+)\/report$/.exec(url.pathname);
    if (request.method === "POST" && report) {
      return handleReport(request, env, Number(report[1]), nowSec());
    }
    if (request.method === "POST" && url.pathname === "/api/events/manual") {
      return handleManualEvent(request, env, nowSec());
    }
    if (request.method === "GET" && url.pathname === TILES_PATH) {
      return tilesResponse(request, env);
    }
    return new Response("Not found", { status: 404 });
  },

  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    // Every run: retry rate-limited pages, re-check upcoming events, and update active flags.
    const now = nowSec();
    try {
      await retryDueUrls(env, now);
      await refreshDueEvents(env, now);
      await markActive(env, now);
    } catch (err) {
      console.error("scheduled job failed", err);
    }
  },
} satisfies ExportedHandler<Env>;
