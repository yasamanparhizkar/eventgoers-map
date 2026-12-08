import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { refreshDueEvents, refreshIntervalS } from "./refresh.ts";
import type { Env } from "./types.ts";

const NOW = 1_900_000_000;
const DAY = 86_400;
const HOUR = 3_600;

test("events within 7 days of their start are checked hourly, later ones daily", () => {
  assert.equal(refreshIntervalS(NOW + 3 * DAY, NOW), HOUR);
  assert.equal(refreshIntervalS(NOW + 30 * DAY, NOW), DAY);
  assert.equal(refreshIntervalS(null, NOW), DAY);
});

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const EVENT_PAGE = `<html><head><script type="application/ld+json">${JSON.stringify({
  "@type": "Event",
  name: "Online Talk",
  startDate: "2099-01-01T10:00:00Z",
  eventAttendanceMode: "https://schema.org/OnlineEventAttendanceMode",
})}</script></head><body>Join us</body></html>`;

function fakeEnv(due: string[]) {
  const sql: string[] = [];
  const DB = {
    prepare(text: string) {
      const stmt = {
        text,
        bind() {
          return stmt;
        },
        async first() {
          sql.push(text);
          return null;
        },
        async all() {
          sql.push(text);
          return { results: text.includes("FROM events") && text.includes("refreshed_at") ? due.map((u) => ({ source_url: u })) : [] };
        },
        async run() {
          sql.push(text);
          return {};
        },
      };
      return stmt;
    },
    async batch() {
      return [];
    },
  };
  return { env: { DB, DEFAULT_TIMEZONE: "America/Toronto", NOMINATIM_CONTACT: "t@example.com" } as unknown as Env, sql };
}

test("a due page is re-fetched and stored again", async () => {
  const { env, sql } = fakeEnv(["https://example.com/talk"]);
  globalThis.fetch = (async (input: string | URL | Request) => {
    if (String(input).endsWith("/robots.txt")) return new Response("", { status: 404 });
    return new Response(EVENT_PAGE, { headers: { "content-type": "text/html" } });
  }) as typeof fetch;
  assert.equal(await refreshDueEvents(env, NOW), 1);
  assert.equal(sql.some((s) => s.startsWith("INSERT INTO events")), true, sql.join("\n"));
});

test("a page that now fails is recorded and its refresh time moved on, without touching the event", async () => {
  const { env, sql } = fakeEnv(["https://example.com/talk"]);
  globalThis.fetch = (async (input: string | URL | Request) => {
    if (String(input).endsWith("/robots.txt")) return new Response("", { status: 404 });
    return new Response("gone", { status: 404 });
  }) as typeof fetch;
  await refreshDueEvents(env, NOW);
  assert.equal(sql.some((s) => s.startsWith("INSERT INTO events")), false);
  assert.equal(sql.some((s) => s.startsWith("UPDATE events SET refreshed_at")), true);
});
