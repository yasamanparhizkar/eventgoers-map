import { test } from "node:test";
import assert from "node:assert/strict";
import { parseDate, parseEvent, registrationFrom } from "./parse.ts";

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
  const r = parseEvent(html, "UTC");
  assert.ok("event" in r);
  const e = r.event;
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
  const r = parseEvent(page({ "@type": "Event", name: "X", startDate: "2027-02-01T10:00:00Z" }), "UTC");
  assert.ok("event" in r);
  assert.equal(r.event.endAt - r.event.startAt, 86_400);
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
  const r = parseEvent(html, "UTC");
  assert.ok("event" in r);
  assert.equal(r.event.isOnline, true);
  assert.equal(r.event.onlinePlatform, "zoom");
  assert.equal(r.event.venueText, null);
});

test("parseEvent: meta tags are used when there is no JSON-LD", () => {
  const html = `<html><head>
    <meta property="og:title" content="Meta Title &amp; More">
    <meta property="og:description" content="Desc">
    <meta property="event:start_time" content="2027-03-01T09:00:00Z">
    </head><body>Register now</body></html>`;
  const r = parseEvent(html, "UTC");
  assert.ok("event" in r);
  assert.equal(r.event.extractedBy, "meta");
  assert.equal(r.event.title, "Meta Title & More");
  assert.equal(r.event.registration, "open");
});

test("parseEvent: no date is reported as a problem", () => {
  assert.deepEqual(parseEvent("<html><body>Nothing here</body></html>", "UTC"), { problem: "no_date" });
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
