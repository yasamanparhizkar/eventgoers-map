import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { authorizeMember, verifyInitData } from "./auth.ts";
import type { Env } from "./types.ts";

const BOT_TOKEN = "123:TEST-TOKEN";
const NOW = 1_900_000_000;

// Builds initData the way Telegram does, using node:crypto (independent of auth.ts).
function signedInitData(fields: Record<string, string>, token = BOT_TOKEN): string {
  const check = Object.entries(fields)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
  const secret = createHmac("sha256", "WebAppData").update(token).digest();
  const hash = createHmac("sha256", secret).update(check).digest("hex");
  return new URLSearchParams({ ...fields, hash }).toString();
}

const user = JSON.stringify({ id: 4242, first_name: "Test" });

test("verifyInitData returns the user id for genuine, recent data", async () => {
  const data = signedInitData({ auth_date: String(NOW - 60), user });
  assert.equal(await verifyInitData(data, BOT_TOKEN, NOW), 4242);
});

test("verifyInitData rejects a tampered user", async () => {
  const data = signedInitData({ auth_date: String(NOW - 60), user }).replace("4242", "9999");
  assert.equal(await verifyInitData(data, BOT_TOKEN, NOW), null);
});

test("verifyInitData rejects data signed with another token", async () => {
  const data = signedInitData({ auth_date: String(NOW - 60), user }, "999:OTHER");
  assert.equal(await verifyInitData(data, BOT_TOKEN, NOW), null);
});

test("verifyInitData rejects data older than a day", async () => {
  const data = signedInitData({ auth_date: String(NOW - 2 * 86_400), user });
  assert.equal(await verifyInitData(data, BOT_TOKEN, NOW), null);
});

test("verifyInitData rejects missing hash", async () => {
  assert.equal(await verifyInitData("auth_date=1&user=%7B%7D", BOT_TOKEN, NOW), null);
});


// Answers Telegram's getChatMember with the given body.
function telegramAnswers(body: unknown): void {
  globalThis.fetch = (async () => Response.json(body)) as typeof fetch;
}

const authEnv = {
  BOT_TOKEN,
  GROUP_CHAT_ID: "-1001234567890",
  REPORT_HASH_SALT: "salt",
} as unknown as Env;

const authRequest = () =>
  new Request("https://example.com/x", { headers: { authorization: `tma ${signedInitData({ auth_date: String(NOW - 60), user: JSON.stringify({ id: 4242 }) })}` } });

test("the group owner passes the membership check", async () => {
  telegramAnswers({ ok: true, result: { status: "creator" } });
  const r = await authorizeMember(authRequest(), authEnv, NOW);
  assert.equal(r.ok, true);
});

test("a restricted member who is still in the group passes", async () => {
  telegramAnswers({ ok: true, result: { status: "restricted", is_member: true } });
  assert.equal((await authorizeMember(authRequest(), authEnv, NOW)).ok, true);
});

test("someone who left the group is refused with 403", async () => {
  telegramAnswers({ ok: true, result: { status: "left" } });
  const r = await authorizeMember(authRequest(), authEnv, NOW);
  assert.equal(r.ok === false && r.status, 403);
});

test("when Telegram cannot answer, the result is 503, not 403", async () => {
  telegramAnswers({ ok: false, description: "Bad Request: chat not found" });
  const r = await authorizeMember(authRequest(), authEnv, NOW);
  assert.equal(r.ok === false && r.status, 503);
});
