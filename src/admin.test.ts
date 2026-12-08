import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { handleAdminCommand } from "./admin.ts";
import type { Env } from "./types.ts";
import type { TgMessage } from "./telegram.ts";

const ADMIN = 1;
const MEMBER = 2;

interface Opts {
  // Ids whose getChatMember status is administrator; everyone else is a member.
  admins?: number[];
  eventExists?: boolean;
  reports?: number;
}

function setup(opts: Opts = {}) {
  const sql: string[] = [];
  const sent: string[] = [];
  const rowsFor = (text: string): unknown[] => {
    if (text.includes("FROM events WHERE id = ?") && opts.eventExists !== false) {
      return [{ id: 7, title: "Board game night", source_url: "https://example.com/games" }];
    }
    if (text.includes("FROM events WHERE source_url = ?") && opts.eventExists !== false) {
      return [{ id: 7, title: "Board game night", source_url: "https://example.com/games" }];
    }
    if (text.includes("FROM reports r JOIN events")) {
      return [{ id: 7, title: "Board game night", n: opts.reports ?? 2 }];
    }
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
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("api.telegram.org")) {
      if (url.endsWith("/getChatMember")) {
        const body = JSON.parse(String(init?.body)) as { user_id: number };
        const status = opts.admins?.includes(body.user_id) ? "administrator" : "member";
        return Response.json({ ok: true, result: { status } });
      }
      if (url.endsWith("/sendMessage")) sent.push(JSON.parse(String(init?.body)).text as string);
      return Response.json({ ok: true, result: {} });
    }
    return new Response("", { status: 404 });
  }) as typeof fetch;
  const env = {
    DB,
    BOT_TOKEN: "t",
    GROUP_CHAT_ID: "-1001234567890",
    NOMINATIM_CONTACT: "t@example.com",
    DEFAULT_TIMEZONE: "America/Toronto",
  } as unknown as Env;
  return { env, sql, sent };
}

const command = (text: string, from: number): TgMessage => ({
  message_id: 99,
  date: 1_900_000_000,
  chat: { id: -1001234567890 },
  from: { id: from },
  text,
});

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("a member's command is ignored: no changes and no reply", async () => {
  const { env, sql, sent } = setup({ admins: [ADMIN] });
  await handleAdminCommand(env, command("/hide 7", MEMBER));
  assert.equal(sql.some((s) => s.startsWith("UPDATE")), false);
  assert.deepEqual(sent, []);
});

test("/hide by an admin sets is_hidden and replies", async () => {
  const { env, sql, sent } = setup({ admins: [ADMIN] });
  await handleAdminCommand(env, command("/hide 7", ADMIN));
  assert.equal(sql.some((s) => s.startsWith("UPDATE events SET is_hidden")), true, sql.join("\n"));
  assert.match(sent[0], /Hidden: #7/);
});

test("/hide with an unknown event says so and changes nothing", async () => {
  const { env, sql, sent } = setup({ admins: [ADMIN], eventExists: false });
  await handleAdminCommand(env, command("/hide 7", ADMIN));
  assert.equal(sql.some((s) => s.startsWith("UPDATE")), false);
  assert.match(sent[0], /No event/);
});

test("/reports lists events with their report counts", async () => {
  const { env, sent } = setup({ admins: [ADMIN], reports: 3 });
  await handleAdminCommand(env, command("/reports", ADMIN));
  assert.match(sent[0], /#7 \(3 reports\) Board game night/);
});

test("/fix rejects an unknown registration status", async () => {
  const { env, sql, sent } = setup({ admins: [ADMIN] });
  await handleAdminCommand(env, command("/fix 7 registration_status=maybe", ADMIN));
  assert.equal(sql.some((s) => s.includes("registration_status = ?")), false);
  assert.match(sent[0], /Usage/);
});

test("/fix sets the title", async () => {
  const { env, sql, sent } = setup({ admins: [ADMIN] });
  await handleAdminCommand(env, command("/fix 7 title=Board game night (fixed)", ADMIN));
  assert.equal(sql.some((s) => s.startsWith("UPDATE events SET title = ?")), true);
  assert.match(sent[0], /Updated #7: title/);
});

test("/reprocess refuses an event that is not on the map", async () => {
  const { env, sent } = setup({ admins: [ADMIN], eventExists: false });
  await handleAdminCommand(env, command("/reprocess https://example.com/games", ADMIN));
  assert.match(sent[0], /isn't on the map/);
});
