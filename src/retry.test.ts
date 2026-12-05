import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { retryDueUrls } from "./retry.ts";
import type { Env } from "./types.ts";

const URL_TALK = "https://example.com/talk";

const EVENT_PAGE = `<html><head><script type="application/ld+json">${JSON.stringify({
  "@type": "Event",
  name: "Online Talk",
  startDate: "2099-01-01T10:00:00Z",
  eventAttendanceMode: "https://schema.org/OnlineEventAttendanceMode",
})}</script></head><body>Join us</body></html>`;

// Fake D1 for the retry cron. Rows are chosen by the statement text.
function fakeEnv() {
  const sql: string[] = [];
  const rowsFor = (text: string): unknown[] => {
    if (text.includes("FROM processed_urls WHERE next_check_at")) return [{ url: URL_TALK }];
    if (text.includes("SELECT id FROM events WHERE source_url")) return [{ id: 7 }];
    if (text.includes("FROM pending_messages WHERE url")) return [{ chat_message_id: 42, posted_at: 1_900_000_000 }];
    return [];
  };
  const DB = {
    prepare(text: string) {
      const stmt = {
        text,
        bind() {
          return stmt;
        },
        async first() {
          sql.push(text);
          return rowsFor(text)[0] ?? null;
        },
        async all() {
          sql.push(text);
          return { results: rowsFor(text) };
        },
        async run() {
          sql.push(text);
          return {};
        },
      };
      return stmt;
    },
    async batch(stmts: Array<{ text: string }>) {
      for (const s of stmts) sql.push(s.text);
      return [];
    },
  };
  return {
    env: { DB, DEFAULT_TIMEZONE: "America/Toronto", NOMINATIM_CONTACT: "test@example.com" } as unknown as Env,
    sql,
  };
}

function mockFetch(status: number, body: string): void {
  globalThis.fetch = (async (input: string | URL | Request) => {
    if (String(input).endsWith("/robots.txt")) return new Response("", { status: 404 });
    return new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8" } });
  }) as typeof fetch;
}

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("a due page that now fetches becomes an event and links its waiting messages", async () => {
  const { env, sql } = fakeEnv();
  mockFetch(200, EVENT_PAGE);
  const count = await retryDueUrls(env, 2_000_000_000);
  assert.equal(count, 1);
  assert.equal(sql.some((s) => s.startsWith("INSERT INTO events")), true, sql.join("\n"));
  assert.equal(
    sql.some((s) => s.includes("INSERT OR IGNORE INTO event_messages (event_id, chat_message_id, posted_at) SELECT")),
    true,
    sql.join("\n"),
  );
});

test("a page that is still rate limited is scheduled again, not stored", async () => {
  const { env, sql } = fakeEnv();
  mockFetch(429, "slow down");
  await retryDueUrls(env, 2_000_000_000);
  assert.equal(sql.some((s) => s.startsWith("INSERT INTO events")), false, sql.join("\n"));
  assert.equal(sql.some((s) => s.startsWith("UPDATE processed_urls SET attempts")), true, sql.join("\n"));
});

test("nothing due means nothing fetched", async () => {
  let fetches = 0;
  globalThis.fetch = (async () => {
    fetches++;
    return new Response("", { status: 404 });
  }) as typeof fetch;
  const env = {
    DB: {
      prepare() {
        const stmt = {
          bind() {
            return stmt;
          },
          async all() {
            return { results: [] };
          },
        };
        return stmt;
      },
    },
    DEFAULT_TIMEZONE: "America/Toronto",
  } as unknown as Env;
  assert.equal(await retryDueUrls(env, 2_000_000_000), 0);
  assert.equal(fetches, 0);
});
