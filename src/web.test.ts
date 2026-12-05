import { test } from "node:test";
import assert from "node:assert/strict";
import { isPrivateHost, isTransient, normalizeUrl, parseRobots } from "./web.ts";

test("normalizeUrl: strips tracking params and fragments", () => {
  const u = normalizeUrl("https://example.com/event?id=5&utm_source=tg&fbclid=abc#top");
  assert.equal(u?.toString(), "https://example.com/event?id=5");
});

test("normalizeUrl: adds https when the scheme is missing", () => {
  assert.equal(normalizeUrl("example.com/x")?.toString(), "https://example.com/x");
});

test("normalizeUrl: rejects non-http schemes", () => {
  assert.equal(normalizeUrl("javascript:alert(1)"), null);
  assert.equal(normalizeUrl("ftp://example.com"), null);
});

test("isPrivateHost: blocks internal addresses", () => {
  for (const h of ["localhost", "127.0.0.1", "10.1.2.3", "192.168.0.5", "172.20.1.1", "169.254.169.254", "[::1]", "svc.internal"]) {
    assert.equal(isPrivateHost(h), true, h);
  }
});

test("isPrivateHost: allows public hosts, including names that start with f", () => {
  for (const h of ["example.com", "8.8.8.8", "172.32.0.1", "fcbarcelona.com"]) {
    assert.equal(isPrivateHost(h), false, h);
  }
});

test("parseRobots: collects Disallow rules for *", () => {
  const rules = parseRobots(`
    User-agent: Googlebot
    Disallow: /private-google

    User-agent: *
    Disallow: /admin   # internal
    Disallow:
    Disallow: /tmp
  `);
  assert.deepEqual(rules, ["/admin", "/tmp"]);
});

test("isTransient: rate limits and server errors are retried, client errors are not", () => {
  assert.equal(isTransient("http_429"), true);
  assert.equal(isTransient("http_503"), true);
  assert.equal(isTransient("http_404"), false);
  assert.equal(isTransient("not_html"), false);
});
