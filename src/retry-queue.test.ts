import { test } from "node:test";
import assert from "node:assert/strict";
import { nextRetryDelay } from "./retry-queue.ts";

test("retries back off: 10 minutes, then 1 hour, then 6 hours, then give up", () => {
  assert.equal(nextRetryDelay(1), 600);
  assert.equal(nextRetryDelay(2), 3600);
  assert.equal(nextRetryDelay(3), 21600);
  assert.equal(nextRetryDelay(4), null);
});
