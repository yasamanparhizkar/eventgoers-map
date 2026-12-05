import { test } from "node:test";
import assert from "node:assert/strict";
import { tilesResponse, TILES_KEY } from "./tiles.ts";
import type { Env } from "./types.ts";

// Fake R2 bucket: resolves a Range header the way R2 does for a simple "bytes=a-b" range.
function fakeEnv(size: number, present = true) {
  const seen: { key: string; range: unknown }[] = [];
  const R2 = {
    async get(key: string, options: { range?: Headers }) {
      seen.push({ key, range: options.range?.get("range") ?? null });
      if (!present) return null;
      const header = options.range?.get("range");
      const m = header ? /bytes=(\d+)-(\d+)/.exec(header) : null;
      const offset = m ? Number(m[1]) : 0;
      const length = m ? Number(m[2]) - offset + 1 : size;
      return {
        size,
        httpEtag: '"abc"',
        range: m ? { offset, length } : undefined,
        body: new Uint8Array(length),
        writeHttpMetadata(headers: Headers) {
          headers.set("content-type", "application/octet-stream");
        },
      };
    },
  };
  return { env: { R2 } as unknown as Env, seen };
}

test("a range request gets 206 with Content-Range for the requested bytes", async () => {
  const { env, seen } = fakeEnv(1000);
  const req = new Request("https://example.com/tiles/toronto.pmtiles", { headers: { Range: "bytes=0-99" } });
  const res = await tilesResponse(req, env);
  assert.equal(res.status, 206);
  assert.equal(res.headers.get("Content-Range"), "bytes 0-99/1000");
  assert.equal(res.headers.get("Content-Length"), "100");
  assert.equal(res.headers.get("Accept-Ranges"), "bytes");
  assert.equal(seen[0].key, TILES_KEY);
  assert.equal(seen[0].range, "bytes=0-99");
});

test("a request without a range gets the whole file with 200", async () => {
  const { env } = fakeEnv(1000);
  const res = await tilesResponse(new Request("https://example.com/tiles/toronto.pmtiles"), env);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Content-Length"), "1000");
  assert.equal(res.headers.get("Content-Range"), null);
});

test("a missing archive returns 404", async () => {
  const { env } = fakeEnv(0, false);
  const res = await tilesResponse(new Request("https://example.com/tiles/toronto.pmtiles"), env);
  assert.equal(res.status, 404);
});
