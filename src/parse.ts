import { decodeEntities } from "./util.ts";

export type Registration = "open" | "waitlist" | "closed" | "unknown";
export type OnlinePlatform = "zoom" | "meet" | "teams" | "webex" | "other";

export interface ParsedEvent {
  title: string | null;
  description: string | null;
  startAt: number | null; // unix seconds, UTC; null when the page gives no date
  endAt: number; // unix seconds, UTC
  venueText: string | null;
  geocodeQuery: string | null;
  registration: Registration;
  isOnline: boolean;
  onlinePlatform: OnlinePlatform | null;
  extractedBy: "jsonld" | "meta";
}


type Json = Record<string, any>;

const DAY_SECONDS = 86_400;

// A page without a date stays on the map for this long after it was last fetched.
export const UNDATED_TTL_S = 30 * DAY_SECONDS;

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const toArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : v == null ? [] : [v]);

// Offset of a timezone from UTC at a given instant, in milliseconds.
function tzOffsetMs(utcMs: number, tz: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  }).formatToParts(new Date(utcMs));
  const v = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const asUtc = Date.UTC(v("year"), v("month") - 1, v("day"), v("hour"), v("minute"), v("second"));
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

// Parses an ISO 8601 date. Without an offset, the value is read in `tz`.
export function parseDate(value: string, tz: string): number | null {
  const trimmed = value.trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/.exec(trimmed);
  if (!m) return null;
  if (m[8]) {
    const t = Date.parse(trimmed);
    return Number.isNaN(t) ? null : Math.floor(t / 1000);
  }
  const guess = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] ?? 0), Number(m[5] ?? 0), Number(m[6] ?? 0));
  const first = guess - tzOffsetMs(guess, tz);
  return Math.floor((guess - tzOffsetMs(first, tz)) / 1000);
}

export function extractJsonLdEvent(html: string): Json | null {
  const nodes: Json[] = [];
  const collect = (data: unknown): void => {
    if (Array.isArray(data)) {
      for (const d of data) collect(d);
    } else if (data && typeof data === "object") {
      const o = data as Json;
      nodes.push(o);
      if (o["@graph"]) collect(o["@graph"]);
    }
  };
  for (const m of html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      collect(JSON.parse(m[1]));
    } catch {
      // Ignore invalid JSON-LD blocks.
    }
  }
  return (
    nodes.find((o) => toArray(o["@type"]).some((t) => typeof t === "string" && t.endsWith("Event"))) ?? null
  );
}

export function metaContent(html: string, key: string): string | null {
  for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
    const name = /(?:property|name)=["']([^"']+)["']/i.exec(tag)?.[1];
    if (name?.toLowerCase() !== key.toLowerCase()) continue;
    const content = /content=["']([^"']*)["']/i.exec(tag)?.[1];
    if (content !== undefined) return decodeEntities(content).trim();
  }
  return null;
}

function titleTag(html: string): string | null {
  const t = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1];
  return t ? str(decodeEntities(t)) : null;
}

// Lowercased visible text, for keyword matching.
export function visibleText(html: string): string {
  const stripped = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ");
  return decodeEntities(stripped).replace(/\s+/g, " ").trim().toLowerCase();
}

function availabilityOf(offers: unknown): string | null {
  for (const o of toArray(offers)) {
    if (o && typeof o === "object") {
      const a = str((o as Json).availability);
      if (a) return a;
    }
  }
  return null;
}

// JSON-LD offers first, then keywords in the visible text (waitlist before closed before open).
export function registrationFrom(offers: unknown, text: string): Registration {
  const availability = availabilityOf(offers)?.toLowerCase() ?? "";
  if (availability.endsWith("soldout")) return "closed";
  if (availability.endsWith("instock") || availability.endsWith("limitedavailability")) return "open";
  if (/\bwaitlist\b|\bwait list\b/.test(text)) return "waitlist";
  if (/sold out|registrations? (is |are |has )?closed|registration has closed/.test(text)) return "closed";
  if (/\bregister\b|\brsvp\b|get tickets/.test(text)) return "open";
  return "unknown";
}

const PLATFORM_LINKS: Array<[RegExp, OnlinePlatform]> = [
  [/zoom\.us\//i, "zoom"],
  [/meet\.google\.com\//i, "meet"],
  [/teams\.(microsoft|live)\.com\//i, "teams"],
  [/webex\.com\//i, "webex"],
];

function detectOnline(node: Json | null, html: string): { isOnline: boolean; onlinePlatform: OnlinePlatform | null } {
  const mode = String(node?.eventAttendanceMode ?? "");
  const virtual = toArray(node?.location).some(
    (l) => l !== null && typeof l === "object" && String((l as Json)["@type"]) === "VirtualLocation",
  );
  const attendanceOnline = /OnlineEventAttendanceMode|MixedEventAttendanceMode/.test(mode);
  const platform = PLATFORM_LINKS.find(([re]) => re.test(html))?.[1] ?? null;
  const isOnline = virtual || attendanceOnline || platform !== null;
  return { isOnline, onlinePlatform: isOnline ? (platform ?? "other") : null };
}

function addressText(a: unknown): string | null {
  if (typeof a === "string") return str(a);
  if (a && typeof a === "object") {
    const o = a as Json;
    const parts = ["streetAddress", "addressLocality", "addressRegion", "postalCode", "addressCountry"]
      .map((k) => str(o[k]))
      .filter((s): s is string => s !== null);
    return parts.join(", ") || null;
  }
  return null;
}

function locationOf(node: Json | null): { venueText: string | null } {
  for (const l of toArray(node?.location)) {
    if (typeof l === "string") return { venueText: str(l) };
    if (l && typeof l === "object") {
      const o = l as Json;
      if (String(o["@type"] ?? "") === "VirtualLocation") continue;
      const text = [str(o.name), addressText(o.address)].filter((s): s is string => s !== null).join(", ");
      return { venueText: text || null };
    }
  }
  return { venueText: null };
}

// Every start date the page gives: the event's own, sub-events (a series), and the meta tag.
function startDateValues(node: Json | null, html: string): string[] {
  const values: unknown[] = [
    ...toArray(node?.startDate),
    ...toArray(node?.subEvent).flatMap((sub) => toArray((sub as Json | null)?.startDate)),
    metaContent(html, "event:start_time"),
  ];
  return values.filter((v): v is string => typeof v === "string" && v.trim() !== "");
}

// Builds the event from an event page. A page without a date is still an event (its start is null).
// With several dates, the event starts at the next upcoming date and stays active until the last one.
// Returns null when the page has no event data at all (JSON-LD Event or event meta tags).
export function parseEvent(html: string, defaultTz: string, now: number): ParsedEvent | null {
  const node = extractJsonLdEvent(html);
  if (!node && metaContent(html, "event:start_time") === null) return null;
  const text = visibleText(html);

  const times = [
    ...new Set(
      startDateValues(node, html)
        .map((v) => parseDate(v, defaultTz))
        .filter((t): t is number => t !== null),
    ),
  ].sort((a, b) => a - b);

  let startAt: number | null = null;
  let endAt: number;
  if (times.length === 0) {
    endAt = now + UNDATED_TTL_S;
  } else {
    startAt = times.find((t) => t >= now) ?? times[times.length - 1];
    const lastStart = times[times.length - 1];
    const endRaw = str(node?.endDate);
    const parsedEnd = endRaw ? parseDate(endRaw, defaultTz) : null;
    endAt = parsedEnd !== null && parsedEnd > lastStart ? parsedEnd : lastStart + DAY_SECONDS;
  }

  const { venueText } = locationOf(node);
  const { isOnline, onlinePlatform } = detectOnline(node, html);

  return {
    title: str(node?.name) ?? metaContent(html, "og:title") ?? titleTag(html),
    description: str(node?.description) ?? metaContent(html, "og:description"),
    startAt,
    endAt,
    venueText,
    geocodeQuery: venueText,
    registration: registrationFrom(node?.offers, text),
    isOnline,
    onlinePlatform,
    extractedBy: node ? "jsonld" : "meta",
  };
}
