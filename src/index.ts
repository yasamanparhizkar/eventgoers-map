// Placeholder entry point. The webhook, API, and cron handlers are added in Milestone 1 and 2.

export interface Env {
  DB: D1Database;
  R2: R2Bucket;
  ASSETS: Fetcher;
  BOT_TOKEN: string;
  WEBHOOK_SECRET: string;
  GROUP_CHAT_ID: string;
  NOMINATIM_CONTACT: string;
  REPORT_HASH_SALT: string;
}

export default {
  async fetch(_request: Request, _env: Env): Promise<Response> {
    return new Response("Not implemented yet", { status: 404 });
  },

  async scheduled(_event: ScheduledController, _env: Env): Promise<void> {
    // Expiry and registration refresh are added in Milestone 3.
  },
};
