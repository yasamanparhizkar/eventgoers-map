import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { handleManualEvent, validateManual } from "./manual-event.ts";
import type { Env } from "./types.ts";

const BOT_TOKEN = "123:TEST-TOKEN";
const NOW = Date.UTC(2026, 11, 4, 12) / 1000; // 2026-12-04 12:00 UTC
const TZ = "America/Toronto";

const valid = {
  title: "Board game night",
  location: "Bloor St W, Toronto",
  online: false,
  start: "2027-01-15T18:00",
  end: "2027-01-15T21:00",
};

// --- validateManual ---

test("a complete form is accepted, with the end time read in Toronto time", () => {
  const r = validateManual(valid, TZ, NOW);
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.event.start, Date.parse("2027-01-15T23:00:00Z") / 1000); // 18:00 EST
  assert.equal(r.event.end, Date.parse("2027-01-16T02:00:00Z") / 1000);
  assert.equal(r.event.location, "Bloor St W, Toronto");
});

test("an empty end defaults to one day after the start", () => {
  const r = validateManual({ ...valid, end: "" }, TZ, NOW);
  assert.ok(r.ok);
  if (r.ok) assert.equal(r.event.end - r.event.start, 86_400);
});

test("the title is required", () => {
  const r = validateManual({ ...valid, title: "  " }, TZ, NOW);
  assert.equal(r.ok, false);
});

test("a location is required unless the event is online", () => {
  assert.equal(validateManual({ ...valid, location: "" }, TZ, NOW).ok, false);
  const online = validateManual({ ...valid, location: "", online: true }, TZ, NOW);
  assert.ok(online.ok);
  if (online.ok) assert.equal(online.event.location, null);
});

test("the end must be after the start", () => {
  const r = validateManual({ ...valid, end: "2027-01-15T17:00" }, TZ, NOW);
  assert.equal(r.ok, false);
});

test("an event that has already ended is refused", () => {
  const r = validateManual({ ...valid, start: "2026-12-01T18:00", end: "2026-12-01T21:00" }, TZ, NOW);
  assert.equal(r.ok, false);
});

test("a missing start is refused", () => {
  assert.equal(validateManual({ ...valid, start: "" }, TZ, NOW).ok, false);
});

// --- handleManualEvent ---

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

interface Opts {
  submissionsInHour?: number;
  memberStatus?: string;
  geocodeHit?: boolean;
}

function setup(opts: Opts = {}) {
  const sql: string[] = [];
  const rowsFor = (text: string): unknown[] => {
    if (text.includes("FROM submissions")) return [{ n: opts.submissionsInHour ?? 0 }];
    if (text.includes("RETURNING id")) return [{ id: 7 }];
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
  };
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("api.telegram.org")) {
      return Response.json({ ok: true, result: { status: opts.memberStatus ?? "member" } });
    }
    if (url.includes("nominatim")) {
      const hits = opts.geocodeHit === false ? [] : [{ lat: "43.66", lon: "-79.41", display_name: "Bloor St W" }];
      return Response.json(hits);
    }
    return new Response("", { status: 404 });
  }) as typeof fetch;
  const env = {
    DB,
    BOT_TOKEN,
    GROUP_CHAT_ID: "-1001234567890",
    REPORT_HASH_SALT: "salt",
    DEFAULT_TIMEZONE: TZ,
    NOMINATIM_CONTACT: "test@example.com",
  } as unknown as Env;
  return { env, sql };
}

const request = (body: unknown, initData: string | null) =>
  new Request("https://example.com/api/events/manual", {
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
  const res = await handleManualEvent(request(valid, null), env, NOW);
  assert.equal(res.status, 401);
});

test("a user who is not in the group is refused", async () => {
  const { env } = setup({ memberStatus: "left" });
  const res = await handleManualEvent(request(valid, signedInitData(5)), env, NOW);
  assert.equal(res.status, 403);
});

test("an invalid form returns the reason", async () => {
  const { env } = setup();
  const res = await handleManualEvent(request({ ...valid, title: "" }, signedInitData(5)), env, NOW);
  assert.equal(res.status, 400);
  assert.match(((await res.json()) as { message: string }).message, /title/i);
});

test("too many events in an hour are rate limited", async () => {
  const { env } = setup({ submissionsInHour: 20 });
  const res = await handleManualEvent(request(valid, signedInitData(5)), env, NOW);
  assert.equal(res.status, 429);
});

test("a location that cannot be found is refused, not stored", async () => {
  const { env, sql } = setup({ geocodeHit: false });
  const res = await handleManualEvent(request(valid, signedInitData(5)), env, NOW);
  assert.equal(res.status, 422);
  assert.equal(sql.some((s) => s.startsWith("INSERT INTO events")), false);
});

test("a valid event is stored as a manual event with its coordinates", async () => {
  const { env, sql } = setup();
  const res = await handleManualEvent(request(valid, signedInitData(5)), env, NOW);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, eventId: 7, title: "Board game night" });
  assert.equal(sql.some((s) => s.startsWith("INSERT INTO events") && s.includes("'manual'")), true);
});

test("an online event is stored without geocoding", async () => {
  const { env, sql } = setup({ geocodeHit: false });
  const res = await handleManualEvent(request({ ...valid, location: "", online: true }, signedInitData(5)), env, NOW);
  assert.equal(res.status, 200);
  assert.equal(sql.some((s) => s.startsWith("INSERT INTO events")), true);
});
