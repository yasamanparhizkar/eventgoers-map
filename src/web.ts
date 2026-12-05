import { sha256Hex } from "./util.ts";

const MAX_BYTES = 2_000_000;
const MAX_REDIRECTS = 5;
const TIMEOUT_MS = 8_000;
export const USER_AGENT = "EventgoersMapBot/1.0 (private event map)";
const TRACKING_PARAM = /^(utm_[a-z]+|fbclid|gclid|mc_cid|mc_eid|igshid)$/i;

export interface PageResult {
  url: string; // final URL after redirects
  html: string;
  hash: string; // SHA-256 of the body
}
export interface PageError {
  error: string; // bad_url | blocked_host | blocked_robots | not_html | too_large | timeout | net_error | redirect_loop | http_<status>
}
export type FetchOutcome = PageResult | PageError;

export function isTransient(error: string): boolean {
  // 429 (rate limited) is temporary too, so it must not remove an existing event.
  return error === "timeout" || error === "net_error" || error === "http_429" || error.startsWith("http_5");
}

export function normalizeUrl(raw: string): URL | null {
  const trimmed = raw.trim();
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let u: URL;
  try {
    u = new URL(withScheme);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  for (const key of [...u.searchParams.keys()]) {
    if (TRACKING_PARAM.test(key)) u.searchParams.delete(key);
  }
  u.hash = "";
  return u;
}

// Blocks obvious internal targets. DNS names that resolve to private IPs cannot be
// checked from inside a Worker, so this is a partial SSRF guard.
export function isPrivateHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (h.includes(":")) return h === "::1" || /^f[cd]/.test(h) || h.startsWith("fe80");
  if (h === "localhost" || /\.(localhost|internal|local)$/.test(h)) return true;
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

// Returns the Disallow prefixes that apply to "*" (or to any group that names "*").
export function parseRobots(text: string): string[] {
  const rules: string[] = [];
  let applies = false;
  let lastWasAgent = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim();
    const idx = line.indexOf(":");
    if (!line || idx < 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    if (key === "user-agent") {
      if (!lastWasAgent) applies = false;
      if (value === "*") applies = true;
      lastWasAgent = true;
    } else {
      lastWasAgent = false;
      if (key === "disallow" && applies && value) rules.push(value);
    }
  }
  return rules;
}

export async function robotsAllows(url: URL, cache: Map<string, string[]>): Promise<boolean> {
  let rules = cache.get(url.origin);
  if (!rules) {
    rules = [];
    try {
      const res = await fetch(`${url.origin}/robots.txt`, {
        headers: { "user-agent": USER_AGENT },
        signal: AbortSignal.timeout(5_000),
      });
      if (res.ok) rules = parseRobots(await res.text());
    } catch {
      // Unreachable robots.txt is treated as "no rules".
    }
    cache.set(url.origin, rules);
  }
  const path = url.pathname + url.search;
  return !rules.some((rule) => path.startsWith(rule));
}

async function readCapped(res: Response): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BYTES) {
      await reader.cancel();
      throw new Error("too_large");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

export async function fetchPage(rawUrl: string, robots: Map<string, string[]>): Promise<FetchOutcome> {
  let current = normalizeUrl(rawUrl);
  if (!current) return { error: "bad_url" };

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (isPrivateHost(current.hostname)) return { error: "blocked_host" };
    if (!(await robotsAllows(current, robots))) return { error: "blocked_robots" };

    let res: Response;
    try {
      res = await fetch(current, {
        redirect: "manual",
        headers: { "user-agent": USER_AGENT, accept: "text/html,application/xhtml+xml" },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      const name = (err as Error).name;
      return { error: name === "TimeoutError" || name === "AbortError" ? "timeout" : "net_error" };
    }

    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel();
      const location = res.headers.get("location");
      if (!location) return { error: `http_${res.status}` };
      let next: URL | null = null;
      try {
        next = normalizeUrl(new URL(location, current).toString());
      } catch {
        next = null;
      }
      if (!next) return { error: "bad_url" };
      current = next;
      continue;
    }

    if (!res.ok) {
      // Temporary diagnostics: which response the target site sent, and why it refused.
      console.log(
        "fetch_http_error",
        JSON.stringify({
          url: current.toString(),
          status: res.status,
          server: res.headers.get("server"),
          cfRay: res.headers.get("cf-ray"),
          cfMitigated: res.headers.get("cf-mitigated"),
          retryAfter: res.headers.get("retry-after"),
          contentType: res.headers.get("content-type"),
        }),
      );
      await res.body?.cancel();
      return { error: `http_${res.status}` };
    }
    const type = res.headers.get("content-type") ?? "";
    if (!type.includes("text/html") && !type.includes("application/xhtml")) {
      await res.body?.cancel();
      return { error: "not_html" };
    }

    let bytes: Uint8Array;
    try {
      bytes = await readCapped(res);
    } catch (err) {
      return { error: (err as Error).message === "too_large" ? "too_large" : "net_error" };
    }
    return {
      url: current.toString(),
      html: new TextDecoder().decode(bytes),
      hash: await sha256Hex(bytes),
    };
  }
  return { error: "redirect_loop" };
}
