import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { processMessage } from "./ingest.ts";
import type { TgMessage } from "./telegram.ts";
import type { Env } from "./types.ts";

// Fake D1 that records every SQL statement and returns no rows.
function fakeEnv(): { env: Env; sql: string[] } {
  const sql: string[] = [];
  const DB = {
    prepare(text: string) {
      const stmt = {
        bind() {
          return stmt;
        },
        async first() {
          sql.push(text);
          return null;
        },
        async all() {
          sql.push(text);
          return { results: [] };
        },
        async run() {
          sql.push(text);
          return {};
        },
      };
      return stmt;
    },
    async batch() {
      sql.push("BATCH");
      return [];
    },
  };
  return {
    env: { DB, DEFAULT_TIMEZONE: "America/Toronto", NOMINATIM_CONTACT: "test@example.com" } as unknown as Env,
    sql,
  };
}

// Serves pages from a map. robots.txt is absent, so it is allowed.
function mockFetch(pages: Record<string, string>): void {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/robots.txt")) return new Response("", { status: 404 });
    const body = pages[url];
    if (body === undefined) return new Response("", { status: 404 });
    return new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } });
  }) as typeof fetch;
}

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

function message(text: string): TgMessage {
  const entities = [...text.matchAll(/https?:\/\/\S+/g)].map((m) => ({
    type: "url",
    offset: m.index,
    length: m[0].length,
  }));
  return { message_id: 42, date: 1_900_000_000, chat: { id: -100123 }, text, entities };
}

const EVENT_PAGE = `<html><head><script type="application/ld+json">${JSON.stringify({
  "@type": "Event",
  name: "Online Talk",
  startDate: "2099-01-01T10:00:00Z",
  eventAttendanceMode: "https://schema.org/OnlineEventAttendanceMode",
})}</script></head><body>Join us</body></html>`;

const BLOG_PAGE = `<html><head><title>My blog</title></head><body>Just a post about tea.</body></html>`;

const isEventWrite = (s: string) => /INSERT INTO events|DELETE FROM events|BATCH|DELETE FROM event_messages/.test(s);

test("message with no link changes nothing", async () => {
  const { env, sql } = fakeEnv();
  mockFetch({});
  await processMessage(env, message("Great meetup last night!"), false);
  assert.deepEqual(sql, []);
});

test("edited message with no link changes nothing", async () => {
  const { env, sql } = fakeEnv();
  mockFetch({});
  await processMessage(env, message("Never mind, see you next time"), true);
  assert.deepEqual(sql, []);
});

test("link that is not an event page changes nothing on the map", async () => {
  const { env, sql } = fakeEnv();
  mockFetch({ "https://example.com/blog": BLOG_PAGE });
  await processMessage(env, message("read https://example.com/blog"), false);
  assert.equal(sql.some(isEventWrite), false, sql.join("\n"));
});

test("edited message whose link is not an event page changes nothing on the map", async () => {
  const { env, sql } = fakeEnv();
  mockFetch({ "https://example.com/blog": BLOG_PAGE });
  await processMessage(env, message("oops, https://example.com/blog"), true);
  assert.equal(sql.some(isEventWrite), false, sql.join("\n"));
});

test("control: an event page does write to the map", async () => {
  const { env, sql } = fakeEnv();
  mockFetch({ "https://example.com/talk": EVENT_PAGE });
  await processMessage(env, message("talk: https://example.com/talk"), false);
  assert.equal(sql.some((s) => s.includes("INSERT INTO events")), true, sql.join("\n"));
});
