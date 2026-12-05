import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { processMessage } from "./ingest.ts";
import type { TgMessage } from "./telegram.ts";
import type { Env } from "./types.ts";

interface FakeOptions {
  // Event ids currently linked to the message being processed.
  linkedEventIds?: number[];
  // Events left without any message link, as returned by the orphan query.
  orphanEventIds?: number[];
  // When true, the page has no event row yet (the default fake pretends it exists).
  noEvent?: boolean;
}

// Fake D1 that records every SQL statement it runs or batches.
function fakeEnv(opts: FakeOptions = {}): { env: Env; sql: string[] } {
  const sql: string[] = [];
  const linked = opts.linkedEventIds ?? [];
  const orphans = opts.orphanEventIds ?? [];

  const rowsFor = (text: string): unknown[] => {
    // Check the orphan query first: its text also contains "SELECT event_id FROM event_messages".
    if (text.includes("NOT IN (SELECT event_id")) {
      return orphans.map((id) => ({ id, source_url: `https://example.com/event-${id}` }));
    }
    if (text.startsWith("SELECT event_id FROM event_messages")) return linked.map((event_id) => ({ event_id }));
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
          if (text.includes("SELECT id FROM events WHERE source_url")) return opts.noEvent ? null : { id: 7 };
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

const isEventWrite = (s: string) => /INSERT INTO events|DELETE FROM events|DELETE FROM event_messages/.test(s);

test("new message with no link changes nothing", async () => {
  const { env, sql } = fakeEnv({ linkedEventIds: [7] });
  mockFetch({});
  await processMessage(env, message("Great meetup last night!"), false);
  assert.deepEqual(sql, []);
});

test("new message with a link that is not an event page changes nothing on the map", async () => {
  const { env, sql } = fakeEnv();
  mockFetch({ "https://example.com/blog": BLOG_PAGE });
  await processMessage(env, message("read https://example.com/blog"), false);
  assert.equal(sql.some(isEventWrite), false, sql.join("\n"));
});

test("edit that removes the event link removes the event from the map", async () => {
  const { env, sql } = fakeEnv({ linkedEventIds: [7], orphanEventIds: [7] });
  mockFetch({});
  await processMessage(env, message("Sorry, wrong post, ignore this"), true);
  assert.ok(sql.includes("DELETE FROM event_messages WHERE chat_message_id = ? AND event_id = ?"), sql.join("\n"));
  assert.ok(sql.includes("DELETE FROM events WHERE id = ?"), sql.join("\n"));
});

test("edit that replaces the event link with a non-event link removes the event", async () => {
  const { env, sql } = fakeEnv({ linkedEventIds: [7], orphanEventIds: [7] });
  mockFetch({ "https://example.com/blog": BLOG_PAGE });
  await processMessage(env, message("oops, https://example.com/blog"), true);
  assert.ok(sql.includes("DELETE FROM events WHERE id = ?"), sql.join("\n"));
});

test("edit that keeps the event link leaves the event in place", async () => {
  const { env, sql } = fakeEnv({ linkedEventIds: [7] });
  mockFetch({ "https://example.com/talk": EVENT_PAGE });
  await processMessage(env, message("fixed typo: https://example.com/talk"), true);
  assert.equal(sql.some((s) => s.startsWith("DELETE FROM events")), false, sql.join("\n"));
  assert.equal(sql.some((s) => s.startsWith("DELETE FROM event_messages")), false, sql.join("\n"));
});

test("control: a new event page writes to the map", async () => {
  const { env, sql } = fakeEnv();
  mockFetch({ "https://example.com/talk": EVENT_PAGE });
  await processMessage(env, message("talk: https://example.com/talk"), false);
  assert.equal(sql.some((s) => s.includes("INSERT INTO events")), true, sql.join("\n"));
});

test("a rate-limited event page is queued for retry, not stored", async () => {
  const { env, sql } = fakeEnv({ noEvent: true });
  globalThis.fetch = (async (input: string | URL | Request) => {
    if (String(input).endsWith("/robots.txt")) return new Response("", { status: 404 });
    return new Response("slow down", { status: 429, headers: { "content-type": "text/html" } });
  }) as typeof fetch;
  await processMessage(env, message("talk: https://example.com/talk"), false);
  assert.equal(sql.some((s) => s.startsWith("INSERT INTO events")), false, sql.join("\n"));
  assert.equal(sql.some((s) => s.startsWith("INSERT OR IGNORE INTO pending_messages")), true, sql.join("\n"));
  assert.equal(sql.some((s) => s.startsWith("UPDATE processed_urls SET attempts")), true, sql.join("\n"));
});

test("an edit that drops a queued link also drops it from the retry queue", async () => {
  const { env, sql } = fakeEnv();
  mockFetch({});
  await processMessage(env, message("sorry, ignore this"), true);
  assert.ok(sql.includes("DELETE FROM pending_messages WHERE chat_message_id = ?"), sql.join("\n"));
});

test("an event page with no location is stored as online", async () => {
  const { env, sql } = fakeEnv({ noEvent: true });
  const NO_LOCATION_PAGE = `<html><head><script type="application/ld+json">${JSON.stringify({
    "@type": "Event",
    name: "Virtual Coffee",
    startDate: "2099-01-01T10:00:00Z",
  })}</script></head><body>Join us</body></html>`;
  mockFetch({ "https://example.com/coffee": NO_LOCATION_PAGE });
  await processMessage(env, message("coffee: https://example.com/coffee"), false);
  assert.equal(sql.some((s) => s.includes("INSERT INTO events")), true, sql.join("\n"));
  assert.equal(sql.some((s) => s.includes("NOT NULL")), false);
});

test("an event whose location cannot be placed notifies the owner", async () => {
  const { env } = fakeEnv({ noEvent: true });
  const PHYSICAL_PAGE = `<html><head><script type="application/ld+json">${JSON.stringify({
    "@type": "Event",
    name: "Hidden Hall Talk",
    startDate: "2099-01-01T10:00:00Z",
    location: { "@type": "Place", name: "Somewhere Hall" },
  })}</script></head><body>Join us</body></html>`;
  const sent: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/robots.txt")) return new Response("", { status: 404 });
    if (url.includes("nominatim")) return new Response("[]", { headers: { "content-type": "application/json" } });
    if (url.includes("api.telegram.org")) {
      if (url.endsWith("/getChatAdministrators")) {
        return Response.json({ ok: true, result: [{ status: "creator", user: { id: 99 } }] });
      }
      if (url.endsWith("/sendMessage")) sent.push(String(init?.body));
      return Response.json({ ok: true, result: {} });
    }
    if (url === "https://example.com/hall") {
      return new Response(PHYSICAL_PAGE, { headers: { "content-type": "text/html" } });
    }
    return new Response("", { status: 404 });
  }) as typeof fetch;
  await processMessage(env, message("talk: https://example.com/hall"), false);
  assert.equal(sent.length, 1, sent.join("\n"));
  assert.match(sent[0], /Somewhere Hall/);
});
