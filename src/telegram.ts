import type { Env } from "./types.ts";

export interface TgEntity {
  type: string;
  offset: number;
  length: number;
  url?: string;
}

export interface TgMessage {
  message_id: number;
  date: number; // unix seconds
  chat: { id: number };
  from?: { id: number; is_bot?: boolean };
  text?: string;
  caption?: string;
  entities?: TgEntity[];
  caption_entities?: TgEntity[];
}

export interface TgUpdate {
  message?: TgMessage;
  edited_message?: TgMessage;
}

// Telegram entity offsets are UTF-16 code units, the same as JS string indexes.
export function extractUrls(msg: TgMessage): string[] {
  const found: string[] = [];
  const sources: Array<[string | undefined, TgEntity[] | undefined]> = [
    [msg.text, msg.entities],
    [msg.caption, msg.caption_entities],
  ];
  for (const [text, entities] of sources) {
    for (const e of entities ?? []) {
      if (e.type === "url" && text) found.push(text.slice(e.offset, e.offset + e.length));
      else if (e.type === "text_link" && e.url) found.push(e.url);
    }
  }
  return [...new Set(found)];
}

export async function callTelegram<T>(
  env: Env,
  method: string,
  body: Record<string, unknown>,
): Promise<T> {
  const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await res.json()) as { ok: boolean; result?: T; description?: string };
  if (!data.ok) throw new Error(`${method} failed: ${data.description ?? res.status}`);
  return data.result as T;
}

// Sends a private message to the group owner. The owner must have started the bot once.
export async function notifyOwner(env: Env, text: string): Promise<void> {
  const admins = await callTelegram<Array<{ status: string; user: { id: number } }>>(
    env,
    "getChatAdministrators",
    { chat_id: env.GROUP_CHAT_ID },
  );
  const owner = admins.find((a) => a.status === "creator");
  if (!owner) throw new Error("group owner not found");
  await callTelegram(env, "sendMessage", { chat_id: owner.user.id, text });
}

// Telegram's membership status for a user in the group, e.g. "member", "left", "kicked".
// Throws when Telegram cannot answer, so a failed lookup is never mistaken for "not a member".
export async function groupStatus(env: Env, userId: number): Promise<{ status: string; isMember: boolean }> {
  const member = await callTelegram<{ status: string; is_member?: boolean }>(env, "getChatMember", {
    chat_id: env.GROUP_CHAT_ID,
    user_id: userId,
  });
  const isMember =
    ["creator", "administrator", "member"].includes(member.status) ||
    (member.status === "restricted" && member.is_member === true);
  return { status: member.status, isMember };
}

// True when the user is in the group: owner, admin, member, or restricted but still in the group.
export async function isGroupMember(env: Env, userId: number): Promise<boolean> {
  return (await groupStatus(env, userId)).isMember;
}

// True when the user is the group owner or an administrator.
export async function isGroupAdmin(env: Env, userId: number): Promise<boolean> {
  try {
    const member = await callTelegram<{ status: string }>(env, "getChatMember", {
      chat_id: env.GROUP_CHAT_ID,
      user_id: userId,
    });
    return member.status === "creator" || member.status === "administrator";
  } catch (err) {
    console.error("admin check failed", err);
    return false;
  }
}

// Replies in the group, to the message that was sent.
export async function replyInGroup(env: Env, replyTo: number, text: string): Promise<void> {
  await callTelegram(env, "sendMessage", {
    chat_id: env.GROUP_CHAT_ID,
    text,
    reply_to_message_id: replyTo,
    allow_sending_without_reply: true,
  });
}
