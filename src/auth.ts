import { groupStatus } from "./telegram.ts";
import type { Env } from "./types.ts";
import { safeEqual, sha256Hex } from "./util.ts";

// Mini App identity: Telegram signs the initData string with the bot token.
// https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
const MAX_AGE_S = 24 * 60 * 60;

const encoder = new TextEncoder();

async function hmac(key: Uint8Array, data: string): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(data)));
}

const toHex = (bytes: Uint8Array): string => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

// Returns the Telegram user id when initData is genuine and recent, otherwise null.
export async function verifyInitData(initData: string, botToken: string, now: number): Promise<number | null> {
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;
  params.delete("hash");

  const checkString = [...params.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
  const secret = await hmac(encoder.encode("WebAppData"), botToken);
  const expected = toHex(await hmac(secret, checkString));
  if (!safeEqual(expected, hash)) return null;

  const authDate = Number(params.get("auth_date"));
  if (!Number.isFinite(authDate) || now - authDate > MAX_AGE_S) return null;

  try {
    const user = JSON.parse(params.get("user") ?? "null") as { id?: unknown } | null;
    return typeof user?.id === "number" ? user.id : null;
  } catch {
    return null;
  }
}

// Checks a Mini App request: a genuine, recent identity from a current group member.
// Returns a salted hash of the user id (never the raw id) for duplicate and rate checks.
export type MemberAuth = { ok: true; userHash: string } | { ok: false; status: 401 | 403 | 503; error: string };

export async function authorizeMember(request: Request, env: Env, now: number): Promise<MemberAuth> {
  const initData = (request.headers.get("authorization") ?? "").replace(/^tma /, "");
  const userId = await verifyInitData(initData, env.BOT_TOKEN, now);
  if (userId === null) return { ok: false, status: 401, error: "unauthorized" };
  let membership: { status: string; isMember: boolean };
  try {
    membership = await groupStatus(env, userId);
  } catch (err) {
    // Telegram could not answer. Logged, so the cause shows in `wrangler tail`.
    console.error("membership check failed", err);
    return { ok: false, status: 503, error: "membership_check_failed" };
  }
  if (!membership.isMember) {
    // Logs Telegram's status only (never the user id), to see why a member was refused.
    console.log(`membership refused: telegram status = ${membership.status}`);
    return { ok: false, status: 403, error: "not_a_member" };
  }
  const userHash = await sha256Hex(new TextEncoder().encode(`${env.REPORT_HASH_SALT}:${userId}`));
  return { ok: true, userHash };
}
