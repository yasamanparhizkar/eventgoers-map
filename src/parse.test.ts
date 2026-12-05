import { test } from "node:test";
import assert from "node:assert/strict";
import { parseDate, parseEvent, registrationFrom, UNDATED_TTL_S, type ParsedEvent } from "./parse.ts";

const NOW = Date.UTC(2026, 11, 4) / 1000; // 2026-12-04

// Parses a page that is expected to be an event.
const parsed = (html: string, tz: string, now: number): ParsedEvent => {
  const r = parseEvent(html, tz, now);
  assert.ok(r, "expected an event");
  return r;
};

const page = (jsonLd: object, body = ""): string =>
  `<html><head><title>Fallback</title>
   <script type="application/ld+json">${JSON.stringify(jsonLd)}</script>
   </head><body>${body}</body></html>`;

test("parseDate: explicit offset is used as-is", () => {
  assert.equal(parseDate("2027-01-15T18:00:00+01:00", "UTC"), Date.parse("2027-01-15T17:00:00Z") / 1000);
});

test("parseDate: no offset is read in the given timezone", () => {
  // Berlin is UTC+1 in January.
  assert.equal(parseDate("2027-01-15T18:00", "Europe/Berlin"), Date.parse("2027-01-15T17:00:00Z") / 1000);
  assert.equal(parseDate("2027-01-15T18:00", "UTC"), Date.parse("2027-01-15T18:00:00Z") / 1000);
});

test("parseDate: rejects garbage", () => {
  assert.equal(parseDate("next tuesday", "UTC"), null);
});

test("parseEvent: JSON-LD in-person event, sold out", () => {
  const html = page(
    {
      "@context": "https://schema.org",
      "@type": "Event",
      name: "Rust Meetup",
      startDate: "2027-01-15T18:00:00+01:00",
      endDate: "2027-01-15T20:00:00+01:00",
      eventAttendanceMode: "https://schema.org/OfflineEventAttendanceMode",
      location: {
        "@type": "Place",
        name: "Hub",
        address: { "@type": "PostalAddress", streetAddress: "1 Main St", addressLocality: "Berlin" },
      },
      offers: { "@type": "Offer", availability: "https://schema.org/SoldOut" },
    },
    "<p>Register</p>",
  );
  const r = parsed(html, "UTC", NOW);
  const e = r;
  assert.equal(e.title, "Rust Meetup");
  assert.equal(e.startAt, Date.parse("2027-01-15T17:00:00Z") / 1000);
  assert.equal(e.endAt, Date.parse("2027-01-15T19:00:00Z") / 1000);
  assert.equal(e.venueText, "Hub, 1 Main St, Berlin");
  assert.equal(e.geocodeQuery, "Hub, 1 Main St, Berlin");
  assert.equal(e.registration, "closed");
  assert.equal(e.isOnline, false);
  assert.equal(e.extractedBy, "jsonld");
});

test("parseEvent: no end date defaults to one day", () => {
  const r = parsed(page({ "@type": "Event", name: "X", startDate: "2027-02-01T10:00:00Z" }), "UTC", NOW);
  assert.equal(r.endAt - (r.startAt ?? 0), 86_400);
});

test("parseEvent: online event with a Zoom link and no location", () => {
  const html = page(
    {
      "@type": "Event",
      name: "Online Talk",
      startDate: "2027-02-01T10:00:00Z",
      eventAttendanceMode: "https://schema.org/OnlineEventAttendanceMode",
    },
    '<a href="https://us02web.zoom.us/j/123">Join</a>',
  );
  const r = parsed(html, "UTC", NOW);
  assert.equal(r.isOnline, true);
  assert.equal(r.onlinePlatform, "zoom");
  assert.equal(r.venueText, null);
});

test("parseEvent: meta tags are used when there is no JSON-LD", () => {
  const html = `<html><head>
    <meta property="og:title" content="Meta Title &amp; More">
    <meta property="og:description" content="Desc">
    <meta property="event:start_time" content="2027-03-01T09:00:00Z">
    </head><body>Register now</body></html>`;
  const r = parsed(html, "UTC", NOW);
  assert.equal(r.extractedBy, "meta");
  assert.equal(r.title, "Meta Title & More");
  assert.equal(r.registration, "open");
});

test("parseEvent: a page with a location but no date is still an event", () => {
  const r = parsed(
    page({ "@type": "Event", name: "Open Mic", location: { name: "Bloor St Cafe" } }),
    "UTC",
    NOW,
  );
  assert.equal(r.startAt, null);
  assert.equal(r.endAt, NOW + UNDATED_TTL_S);
  assert.equal(r.venueText, "Bloor St Cafe");
});

test("parseEvent: a page with no event data is not an event", () => {
  assert.equal(parseEvent("<html><head><title>Blog</title></head><body>Tea</body></html>", "UTC", NOW), null);
});

test("parseEvent: several dates start at the next upcoming one and last until the final date", () => {
  const r = parsed(
    page({
      "@type": "Event",
      name: "Workshop series",
      startDate: ["2026-11-01T18:00:00Z", "2027-01-10T18:00:00Z", "2027-02-07T18:00:00Z"],
    }),
    "UTC",
    NOW,
  );
  assert.equal(r.startAt, Date.parse("2027-01-10T18:00:00Z") / 1000);
  assert.equal(r.endAt, Date.parse("2027-02-07T18:00:00Z") / 1000 + 86_400);
});

test("parseEvent: sub-event dates are used when the page lists a series", () => {
  const r = parsed(
    page({
      "@type": "Event",
      name: "Meetup series",
      subEvent: [{ startDate: "2027-03-01T18:00:00Z" }, { startDate: "2027-03-08T18:00:00Z" }],
    }),
    "UTC",
    NOW,
  );
  assert.equal(r.startAt, Date.parse("2027-03-01T18:00:00Z") / 1000);
});

test("parseEvent: when every date has passed, the latest one is kept", () => {
  const r = parsed(
    page({ "@type": "Event", name: "Old", startDate: ["2025-01-01T10:00:00Z", "2025-02-01T10:00:00Z"] }),
    "UTC",
    NOW,
  );
  assert.equal(r.startAt, Date.parse("2025-02-01T10:00:00Z") / 1000);
});

test("registrationFrom: waitlist wins over open keywords", () => {
  assert.equal(registrationFrom(undefined, "Join waitlist. Register here"), "waitlist");
});

test("registrationFrom: unknown when nothing matches", () => {
  assert.equal(registrationFrom(undefined, "Come along and meet people"), "unknown");
});

test("registrationFrom: InStock in JSON-LD is open", () => {
  assert.equal(registrationFrom({ availability: "http://schema.org/InStock" }, "sold out"), "open");
});
