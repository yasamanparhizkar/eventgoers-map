import type { Env } from "./types.ts";

// The basemap archive, uploaded to R2 with `wrangler r2 object put`.
export const TILES_PATH = "/tiles/toronto.pmtiles";
export const TILES_KEY = "toronto.pmtiles";

// Serves the PMTiles archive from R2. PMTiles reads it with HTTP range requests,
// so byte ranges must be answered with 206 and a Content-Range header.
export async function tilesResponse(request: Request, env: Env): Promise<Response> {
  const object = await env.R2.get(TILES_KEY, { range: request.headers });
  if (object === null) return new Response("Not found", { status: 404 });

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("Accept-Ranges", "bytes");
  headers.set("ETag", object.httpEtag);
  headers.set("Cache-Control", "public, max-age=86400");

  // R2 reports the resolved byte range only when a Range header was sent.
  const range = object.range as { offset?: number; length?: number } | undefined;
  if (range && range.offset !== undefined && range.length !== undefined) {
    const end = range.offset + range.length - 1;
    headers.set("Content-Range", `bytes ${range.offset}-${end}/${object.size}`);
    headers.set("Content-Length", String(range.length));
    return new Response(object.body, { status: 206, headers });
  }

  headers.set("Content-Length", String(object.size));
  return new Response(object.body, { status: 200, headers });
}
