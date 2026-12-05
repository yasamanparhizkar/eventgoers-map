import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { verifyInitData } from "./auth.ts";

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
