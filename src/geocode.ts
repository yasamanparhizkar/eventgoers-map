import type { Env } from "./types.ts";
import { nowSec, sleep } from "./util.ts";

export interface GeoResult {
  lat: number;
  lng: number;
  display: string;
}

let lastRequestAt = 0;

export function normalizeQuery(q: string): string {
  return q.toLowerCase().replace(/\s+/g, " ").trim();
}

// Nominatim, at most one request per second, cached in geocode_cache (cache misses only).
// Returns null when there is no match or the geocoder is unavailable. Unavailable results are not cached.
export async function geocode(env: Env, query: string): Promise<GeoResult | null> {
  const key = normalizeQuery(query);
  const cached = await env.DB.prepare("SELECT lat, lng, display FROM geocode_cache WHERE query = ?")
    .bind(key)
    .first<{ lat: number | null; lng: number | null; display: string | null }>();
  if (cached) {
    if (cached.lat === null || cached.lng === null) return null;
    return { lat: cached.lat, lng: cached.lng, display: cached.display ?? "" };
  }

  const wait = lastRequestAt + 1_000 - Date.now();
  if (wait > 0) await sleep(wait);
  lastRequestAt = Date.now();

  let results: Array<{ lat: string; lon: string; display_name: string }>;
  try {
    const res = await fetch(
      `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&q=${encodeURIComponent(query)}`,
      {
        headers: { "user-agent": `EventgoersMap/1.0 (${env.NOMINATIM_CONTACT})`, "accept-language": "en" },
        signal: AbortSignal.timeout(8_000),
      },
    );
    if (!res.ok) return null;
    results = (await res.json()) as typeof results;
  } catch {
    return null;
  }

  const top = results[0];
  const lat = top ? Number(top.lat) : null;
  const lng = top ? Number(top.lon) : null;
  const display = top?.display_name ?? null;
  await env.DB.prepare(
    "INSERT OR REPLACE INTO geocode_cache (query, lat, lng, timezone, display, fetched_at) VALUES (?, ?, ?, NULL, ?, ?)",
  )
    .bind(key, lat, lng, display, nowSec())
    .run();
  return top && lat !== null && lng !== null ? { lat, lng, display: display ?? "" } : null;
}
