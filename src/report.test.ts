import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { handleReport } from "./report.ts";
import type { Env } from "./types.ts";

const BOT_TOKEN = "123:TEST-TOKEN";
const NOW = 1_900_000_000;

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

function setup(opts: { eventExists?: boolean; alreadyReported?: boolean; memberStatus?: string } = {}) {
  const sql: string[] = [];
  const binds: unknown[][] = [];
  const rowsFor = (text: string): unknown[] => {
    if (text.startsWith("SELECT id FROM events") && opts.eventExists !== false) return [{ id: 7 }];
    if (text.startsWith("SELECT id FROM reports") && opts.alreadyReported) return [{ id: 1 }];
    return [];
  };
  const DB = {
    prepare(text: string) {
      let values: unknown[] = [];
      const stmt = {
        bind(...v: unknown[]) {
          values = v;
          return stmt;
        },
        async first() {
          sql.push(text);
          binds.push(values);
          return rowsFor(text)[0] ?? null;
        },
        async run() {
          sql.push(text);
          binds.push(values);
          return {};
        },
      };
      return stmt;
    },
  };
  globalThis.fetch = (async (input: string | URL | Request) => {
    if (String(input).includes("getChatMember")) {
      return Response.json({ ok: true, result: { status: opts.memberStatus ?? "member" } });
    }
    return new Response("", { status: 404 });
  }) as typeof fetch;
  const env = { DB, BOT_TOKEN, GROUP_CHAT_ID: "-1001234567890", REPORT_HASH_SALT: "salt" } as unknown as Env;
  return { env, sql, binds };
}

const request = (initData: string | null) =>
  new Request("https://example.com/api/events/7/report", {
    method: "POST",
    headers: initData === null ? {} : { authorization: `tma ${initData}` },
  });

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("no identity is unauthorized", async () => {
  const { env } = setup();
  assert.equal((await handleReport(request(null), env, 7, NOW)).status, 401);
});

test("a non-member cannot report", async () => {
  const { env, sql } = setup({ memberStatus: "left" });
  assert.equal((await handleReport(request(signedInitData(5)), env, 7, NOW)).status, 403);
  assert.equal(sql.some((s) => s.startsWith("INSERT INTO reports")), false);
});

test("reporting a missing event returns 404", async () => {
  const { env } = setup({ eventExists: false });
  assert.equal((await handleReport(request(signedInitData(5)), env, 7, NOW)).status, 404);
});

test("a report is stored with a hash of the user, not the user id", async () => {
  const { env, sql, binds } = setup();
  const res = await handleReport(request(signedInitData(5)), env, 7, NOW);
  assert.deepEqual(await res.json(), { ok: true, duplicate: false });
  const insert = sql.findIndex((s) => s.startsWith("INSERT INTO reports"));
  assert.notEqual(insert, -1);
  assert.equal(binds[insert].includes(5), false, "raw user id must not be stored");
});

test("a second report from the same user is acknowledged but not stored again", async () => {
  const { env, sql } = setup({ alreadyReported: true });
  const res = await handleReport(request(signedInitData(5)), env, 7, NOW);
  assert.deepEqual(await res.json(), { ok: true, duplicate: true });
  assert.equal(sql.some((s) => s.startsWith("INSERT INTO reports")), false);
});
