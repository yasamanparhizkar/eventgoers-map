import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { handleSubmit } from "./submit.ts";
import type { Env } from "./types.ts";

const BOT_TOKEN = "123:TEST-TOKEN";
const NOW = 1_900_000_000;
const GROUP = "-1001234567890";

function signedInitData(userId: number): string {
  const fields: Record<string, string> = { auth_date: String(NOW - 60), user: JSON.stringify({ id: userId }) };
  const check = Object.entries(fields)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
  const secret = createHmac("sha256", "WebAppData").update(BOT_TOKEN).digest();
  const hash = createHmac("sha256", secret).update(check).digest("hex");
  return new URLSearchParams({ ...fields, hash }).toString();
}

const EVENT_PAGE = `<html><head><script type="application/ld+json">${JSON.stringify({
  "@type": "Event",
  name: "Online Talk",
  startDate: "2099-01-01T10:00:00Z",
  eventAttendanceMode: "https://schema.org/OnlineEventAttendanceMode",
})}</script></head><body>Join us</body></html>`;

interface Opts {
  submissionsInHour?: number;
  memberStatus?: string;
  page?: string;
}

function setup(opts: Opts = {}) {
  const sql: string[] = [];
  const rowsFor = (text: string): unknown[] => {
    if (text.includes("FROM submissions")) return [{ n: opts.submissionsInHour ?? 0 }];
    if (text.includes("SELECT id FROM events WHERE source_url")) return [{ id: 7 }];
    if (text.includes("SELECT title FROM events")) return [{ title: "Online Talk" }];
    if (text.includes("SELECT status FROM processed_urls")) return [{ status: "not_event" }];
    return [];
  };
  const DB = {
    prepare(text: string) {
      const stmt = {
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
    async batch() {
      return [];
    },
  };
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("api.telegram.org")) {
      return Response.json({ ok: true, result: { status: opts.memberStatus ?? "member" } });
    }
    if (url.endsWith("/robots.txt")) return new Response("", { status: 404 });
    if (url === "https://example.com/talk") {
      return new Response(opts.page ?? EVENT_PAGE, { headers: { "content-type": "text/html" } });
    }
    return new Response("", { status: 404 });
  }) as typeof fetch;
  const env = {
    DB,
    BOT_TOKEN,
    GROUP_CHAT_ID: GROUP,
    REPORT_HASH_SALT: "salt",
    DEFAULT_TIMEZONE: "America/Toronto",
    NOMINATIM_CONTACT: "test@example.com",
  } as unknown as Env;
  return { env, sql };
}

const request = (body: unknown, initData: string | null) =>
  new Request("https://example.com/api/submit", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(initData === null ? {} : { authorization: `tma ${initData}` }),
    },
    body: JSON.stringify(body),
  });

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("no valid identity is unauthorized", async () => {
  const { env } = setup();
  const res = await handleSubmit(request({ url: "https://example.com/talk" }, null), env, NOW);
  assert.equal(res.status, 401);
});

test("a user who is not in the group is refused", async () => {
  const { env } = setup({ memberStatus: "left" });
  const res = await handleSubmit(request({ url: "https://example.com/talk" }, signedInitData(5)), env, NOW);
  assert.equal(res.status, 403);
});

test("a link that is not a web address is rejected", async () => {
  const { env } = setup();
  const res = await handleSubmit(request({ url: "ftp://example.com/x" }, signedInitData(5)), env, NOW);
  assert.equal(res.status, 400);
});

test("too many submissions in an hour are rate limited", async () => {
  const { env } = setup({ submissionsInHour: 20 });
  const res = await handleSubmit(request({ url: "https://example.com/talk" }, signedInitData(5)), env, NOW);
  assert.equal(res.status, 429);
});

test("a page that is not an event is reported back, not stored", async () => {
  const { env, sql } = setup({ page: "<html><body>Just a blog</body></html>" });
  const res = await handleSubmit(request({ url: "https://example.com/talk" }, signedInitData(5)), env, NOW);
  assert.equal(res.status, 422);
  assert.equal(sql.some((s) => s.includes("submitted_at")), false);
});

test("a valid event is stored as added from the Mini App", async () => {
  const { env, sql } = setup();
  const res = await handleSubmit(request({ url: "https://example.com/talk" }, signedInitData(5)), env, NOW);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, eventId: 7, title: "Online Talk" });
  assert.equal(sql.some((s) => s.startsWith("UPDATE events SET submitted_at")), true);
});
