import { test } from "node:test";
import assert from "node:assert/strict";
import { loadActiveEvents, messageLink } from "./api.ts";
import type { Env } from "./types.ts";

// Fake D1 for one SELECT: records the bound values and returns the given rows.
function fakeEnv(rows: unknown[], groupChatId = "-1001234567890") {
  const calls: { sql: string; binds: unknown[] }[] = [];
  const DB = {
    prepare(sql: string) {
      let binds: unknown[] = [];
      const stmt = {
        bind(...values: unknown[]) {
          binds = values;
          return stmt;
        },
        async all() {
          calls.push({ sql, binds });
          return { results: rows };
        },
      };
      return stmt;
    },
  };
  return { env: { DB, GROUP_CHAT_ID: groupChatId } as unknown as Env, calls };
}

const row = (overrides: Record<string, unknown> = {}) => ({
  id: 1,
  title: "Board game night",
  start_at: 1_900_000_000,
  end_at: 1_900_010_000,
  timezone: "America/Toronto",
  venue_text: "Bloor St",
  lat: 43.66,
  lng: -79.41,
  registration_status: "open",
  is_online: 0,
  online_platform: null,
  latest_message_id: 555,
  ...overrides,
});

test("messageLink turns a supergroup id into a t.me/c link", () => {
  assert.equal(messageLink("-1001234567890", 42), "https://t.me/c/1234567890/42");
});

test("messageLink is null for ids that are not supergroup ids", () => {
  assert.equal(messageLink("12345", 42), null);
  assert.equal(messageLink("-1001234567890", null), null);
});

test("loadActiveEvents excludes hidden and ended events and keeps online ones", async () => {
  const { env, calls } = fakeEnv([]);
  await loadActiveEvents(env, 1_800_000_000);
  const sql = calls[0].sql;
  assert.match(sql, /is_hidden = 0/);
  assert.match(sql, /end_at > \?/);
  assert.match(sql, /is_online = 1 OR \(e\.lat IS NOT NULL/);
  assert.deepEqual(calls[0].binds, [1_800_000_000]);
});

test("loadActiveEvents maps rows to the public shape with a message link", async () => {
  const { env } = fakeEnv([row(), row({ id: 2, is_online: 1, lat: null, lng: null, latest_message_id: null })]);
  const events = await loadActiveEvents(env, 1_800_000_000);
  assert.deepEqual(events[0], {
    id: 1,
    title: "Board game night",
    start_at: 1_900_000_000,
    end_at: 1_900_010_000,
    timezone: "America/Toronto",
    venue_text: "Bloor St",
    lat: 43.66,
    lng: -79.41,
    registration_status: "open",
    is_online: false,
    online_platform: null,
    message_url: "https://t.me/c/1234567890/555",
  });
  assert.equal(events[1].is_online, true);
  assert.equal(events[1].message_url, null);
});
