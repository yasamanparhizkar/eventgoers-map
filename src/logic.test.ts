import { test } from "node:test";
import assert from "node:assert/strict";
import { colorFor, formatAgo, groupByLocation, onlineEvents } from "../public/logic.js";

interface Ev {
  id: number;
  start_at: number | null;
  lat: number | null;
  lng: number | null;
  registration_status: string;
  is_online: boolean;
}

const ev = (id: number, overrides: Partial<Ev> = {}): Ev => ({
  id,
  start_at: id * 100,
  lat: 43.66,
  lng: -79.41,
  registration_status: "open",
  is_online: false,
  ...overrides,
});

test("a location with one open or unknown event is blue", () => {
  assert.equal(colorFor([ev(1, { registration_status: "waitlist" }), ev(2, { registration_status: "open" })]), "blue");
  assert.equal(colorFor([ev(1, { registration_status: "unknown" })]), "blue");
});

test("a location is grey only when every event is waitlist or closed", () => {
  assert.equal(colorFor([ev(1, { registration_status: "waitlist" }), ev(2, { registration_status: "closed" })]), "grey");
});

test("events at the same coordinates share one group, sorted by start time", () => {
  const groups = groupByLocation([ev(2), ev(1, { lat: 43.660001, lng: -79.410001 }), ev(3, { lat: 43.7, lng: -79.4 })]);
  assert.equal(groups.length, 2);
  assert.deepEqual(groups[0].events.map((e: Ev) => e.id), [1, 2]);
  assert.equal(groups[0].color, "blue");
});

test("events without coordinates are left off the map groups", () => {
  const groups = groupByLocation([ev(1, { lat: null, lng: null, is_online: true })]);
  assert.equal(groups.length, 0);
});

test("online list includes hybrid events, sorted by start time", () => {
  const list = onlineEvents([ev(3, { is_online: true }), ev(1), ev(2, { is_online: true })]);
  assert.deepEqual(list.map((e: Ev) => e.id), [2, 3]);
});

test("formatAgo reads naturally at each scale", () => {
  assert.equal(formatAgo(2), "just now");
  assert.equal(formatAgo(25), "25 s ago");
  assert.equal(formatAgo(130), "2 min ago");
});

test("undated events sort after dated ones in the online list", () => {
  const list = onlineEvents([
    { id: 1, start_at: null, is_online: true, registration_status: "open", lat: null, lng: null },
    { id: 2, start_at: 500, is_online: true, registration_status: "open", lat: null, lng: null },
  ]);
  assert.deepEqual(list.map((e: Ev) => e.id), [2, 1]);
});
