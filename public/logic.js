// Display rules for the Mini App. Pure functions, so they can be tested without a browser.

// Waitlist and closed registrations are grey; open and unknown are blue.
export function isGrey(event) {
  return event.registration_status === "waitlist" || event.registration_status === "closed";
}

// A group is grey only when every event in it is grey.
export function colorFor(events) {
  return events.length > 0 && events.every(isGrey) ? "grey" : "blue";
}

// Undated events (start_at null) sort after dated ones.
export function byStart(a, b) {
  const x = a.start_at ?? Infinity;
  const y = b.start_at ?? Infinity;
  return x === y ? 0 : x < y ? -1 : 1;
}

// Events at the same coordinates (5 decimals, about 1 m) share one marker.
export function locationKey(event) {
  return `${event.lat.toFixed(5)},${event.lng.toFixed(5)}`;
}

export function groupByLocation(events) {
  const groups = new Map();
  for (const event of events) {
    if (event.lat === null || event.lng === null) continue;
    const key = locationKey(event);
    if (!groups.has(key)) groups.set(key, { key, lat: event.lat, lng: event.lng, events: [] });
    groups.get(key).events.push(event);
  }
  const result = [...groups.values()];
  for (const group of result) {
    group.events.sort(byStart);
    group.color = colorFor(group.events);
  }
  return result;
}

// Hybrid events are included here as well as on the map.
export function onlineEvents(events) {
  return events.filter((e) => e.is_online).sort(byStart);
}

export function formatAgo(seconds) {
  if (seconds < 5) return "just now";
  if (seconds < 60) return `${seconds} s ago`;
  return `${Math.floor(seconds / 60)} min ago`;
}
