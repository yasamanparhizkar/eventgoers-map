import { deleteOrphanEvents, recordStatus, storePage } from "./ingest.ts";
import { enforceRetention } from "./retention.ts";
import { dueRetries, pendingMessages, scheduleRetry, settleQueued } from "./retry-queue.ts";
import type { Env } from "./types.ts";
import { fetchPage, isTransient } from "./web.ts";

// Pages retried per cron run, so one run stays well within Worker limits.
const BATCH_SIZE = 5;

// Retries pages whose retry is due. Called from the cron trigger.
export async function retryDueUrls(env: Env, now: number): Promise<number> {
  const due = await dueRetries(env, now, BATCH_SIZE);
  for (const url of due) await retryUrl(env, url, now);
  if (due.length > 0) {
    await deleteOrphanEvents(env);
    await enforceRetention(env);
  }
  return due.length;
}

async function retryUrl(env: Env, url: string, now: number): Promise<void> {
  // Nothing is waiting for this page any more (its messages were edited away).
  if ((await pendingMessages(env, url)).length === 0) {
    await settleQueued(env, url, null);
    return;
  }

  // The robots cache is per call, so each retry reads robots.txt again.
  const outcome = await fetchPage(url, new Map());
  if ("error" in outcome) {
    await recordStatus(env, url, null, outcome.error);
    // Wait again if the error is temporary and retries are left; otherwise give up on this page.
    if (isTransient(outcome.error) && (await scheduleRetry(env, url, now))) return;
    await settleQueued(env, url, null);
    return;
  }

  const id = await storePage(env, outcome);
  await settleQueued(env, url, id);
}
