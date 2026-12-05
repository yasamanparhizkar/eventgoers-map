import { eventsResponse } from "./api.ts";
import { processMessage } from "./ingest.ts";
import { retryDueUrls } from "./retry.ts";
import { handleManualEvent } from "./manual-event.ts";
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
    if (request.method === "POST" && url.pathname === "/api/events/manual") {
      return handleManualEvent(request, env, nowSec());
    }
    if (request.method === "GET" && url.pathname === TILES_PATH) {
      return tilesResponse(request, env);
    }
    return new Response("Not found", { status: 404 });
  },

  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    // Retries pages that were rate limited. Expiry and registration refresh come in Milestone 3.
    try {
      await retryDueUrls(env, nowSec());
    } catch (err) {
      console.error("retry failed", err);
    }
  },
} satisfies ExportedHandler<Env>;
