export interface Env {
  DB: D1Database;
  R2: R2Bucket;
  ASSETS: Fetcher;
  BOT_TOKEN: string;
  WEBHOOK_SECRET: string;
  GROUP_CHAT_ID: string;
  NOMINATIM_CONTACT: string;
  REPORT_HASH_SALT: string;
  // IANA timezone used for dates without an offset, e.g. "Europe/Berlin"
  DEFAULT_TIMEZONE: string;
}
