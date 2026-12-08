import { byStart, colorFor, formatAgo, groupByLocation, onlineEvents } from "./logic.js";

const POLL_MS = 25_000;
const SUPPORT_URL = "https://ko-fi.com/yasamanp";
const TORONTO = [-79.3832, 43.6532];

const tg = window.Telegram?.WebApp;
const $ = (id) => document.getElementById(id);

// State from the last successful poll. The panel is re-rendered from it on every poll.
const state = { events: [], groups: [], updatedAt: null };
// What the side panel shows: { type: "online" } or { type: "group", key }, or null when closed.
let panelState = null;

// Telegram: match the app's colors to the user's theme.
if (tg) {
  tg.ready();
  tg.expand();
  const p = tg.themeParams ?? {};
  const root = document.documentElement.style;
  if (p.bg_color) root.setProperty("--bg", p.bg_color);
  if (p.text_color) root.setProperty("--text", p.text_color);
  if (p.hint_color) root.setProperty("--hint", p.hint_color);
  if (p.button_color) root.setProperty("--button", p.button_color);
}

// Basemap: Protomaps extract served from R2 through this Worker.
const protocol = new pmtiles.Protocol();
maplibregl.addProtocol("pmtiles", protocol.tile);

const map = new maplibregl.Map({
  container: "map",
  style: basemapStyle(),
  center: TORONTO,
  zoom: 11,
  attributionControl: { compact: true },
});
map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");
map.on("error", (e) => console.error("map error", e.error));

function basemapStyle() {
  return {
    version: 8,
    glyphs: "https://protomaps.github.io/basemaps-assets/fonts/{fontstack}/{range}.pbf",
    sources: {
      basemap: {
        type: "vector",
        url: `pmtiles://${location.origin}/tiles/toronto.pmtiles`,
        attribution:
          '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> · <a href="https://protomaps.com">Protomaps</a>',
      },
    },
    layers: [
      { id: "background", type: "background", paint: { "background-color": "#f2efe9" } },
      { id: "water", type: "fill", source: "basemap", "source-layer": "water", paint: { "fill-color": "#a6cbe3" } },
      {
        id: "parks",
        type: "fill",
        source: "basemap",
        "source-layer": "landuse",
        filter: ["==", ["get", "kind"], "park"],
        paint: { "fill-color": "#cde7b0" },
      },
      {
        id: "roads",
        type: "line",
        source: "basemap",
        "source-layer": "roads",
        paint: {
          "line-color": "#ffffff",
          "line-width": ["interpolate", ["linear"], ["zoom"], 8, 0.3, 14, 4],
        },
      },
      {
        id: "place-labels",
        type: "symbol",
        source: "basemap",
        "source-layer": "places",
        minzoom: 12,
        layout: { "text-field": ["get", "name"], "text-font": ["Noto Sans Regular"], "text-size": 12 },
        paint: { "text-color": "#333333", "text-halo-color": "#ffffff", "text-halo-width": 1 },
      },
      {
        // Street names, placed along the line of the road.
        id: "road-labels",
        type: "symbol",
        source: "basemap",
        "source-layer": "roads",
        minzoom: 13,
        layout: {
          "symbol-placement": "line",
          "text-field": ["get", "name"],
          "text-font": ["Noto Sans Regular"],
          "text-size": 11,
          "text-max-angle": 30,
        },
        paint: { "text-color": "#444444", "text-halo-color": "#ffffff", "text-halo-width": 1.5 },
      },
      {
        // Named buildings and businesses (the basemap has no building names on its own).
        id: "poi-labels",
        type: "symbol",
        source: "basemap",
        "source-layer": "pois",
        minzoom: 15,
        layout: {
          "text-field": ["get", "name"],
          "text-font": ["Noto Sans Regular"],
          "text-size": 11,
          "text-anchor": "top",
          "text-offset": [0, 0.6],
          "text-optional": true,
        },
        paint: { "text-color": "#555555", "text-halo-color": "#ffffff", "text-halo-width": 1 },
      },
    ],
  };
}

// Markers: one per location, updated in place on each poll.
const markers = new Map(); // location key -> { el, marker }

function renderMarkers() {
  const seen = new Set();
  for (const group of state.groups) {
    seen.add(group.key);
    let entry = markers.get(group.key);
    if (!entry) {
      const el = document.createElement("button");
      el.className = "marker";
      el.addEventListener("click", () => openPanel({ type: "group", key: group.key }));
      const marker = new maplibregl.Marker({ element: el }).setLngLat([group.lng, group.lat]).addTo(map);
      entry = { el, marker };
      markers.set(group.key, entry);
    }
    entry.el.dataset.color = group.color;
    entry.el.textContent = group.events.length > 1 ? String(group.events.length) : "";
    entry.el.setAttribute("aria-label", `${group.events.length} event(s) here`);
  }
  for (const [key, entry] of markers) {
    if (!seen.has(key)) {
      entry.marker.remove();
      markers.delete(key);
    }
  }
}

function renderOnlineButton() {
  const online = onlineEvents(state.events);
  const btn = $("online-btn");
  btn.dataset.color = online.length > 0 ? colorFor(online) : "grey";
  $("online-count").textContent = String(online.length);
}

// Side panel
function openPanel(next) {
  const same = panelState && next && panelState.type === next.type && panelState.key === next.key;
  panelState = same ? null : next;
  renderPanel();
}

function renderPanel() {
  const panel = $("panel");
  if (!panelState) {
    panel.hidden = true;
    return;
  }
  let events;
  let title;
  if (panelState.type === "online") {
    events = onlineEvents(state.events);
    title = events.length ? `Online events (${events.length})` : "No online events now";
  } else {
    const group = state.groups.find((g) => g.key === panelState.key);
    events = group ? [...group.events].sort(byStart) : [];
    title = events.length ? `Events here (${events.length})` : "These events have ended";
  }
  $("panel-title").textContent = title;
  $("panel-list").replaceChildren(...events.map(entryElement));
  panel.hidden = false;
}

// Long-press (about 1.5 s) on an entry offers to report the event. Inside Telegram only.
const LONG_PRESS_MS = 1500;

function entryElement(event) {
  const li = document.createElement("li");
  const btn = document.createElement("button");
  btn.className = "entry";
  btn.textContent = event.title || "Untitled event";
  // aria-disabled rather than disabled, so long-press still works on entries without a message.
  btn.setAttribute("aria-disabled", String(!event.message_url));
  let timer = null;
  let longPressed = false;
  btn.addEventListener("click", () => {
    if (longPressed) return;
    openMessage(event.message_url);
  });
  if (tg?.initData) {
    btn.addEventListener("pointerdown", () => {
      longPressed = false;
      timer = setTimeout(() => {
        longPressed = true;
        reportEvent(event);
      }, LONG_PRESS_MS);
    });
    for (const type of ["pointerup", "pointerleave", "pointercancel"]) {
      btn.addEventListener(type, () => clearTimeout(timer));
    }
    // Desktop: right-click offers the same report.
    btn.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      reportEvent(event);
    });
  }
  li.append(btn);
  return li;
}

async function reportEvent(event) {
  const question = `Report "${event.title ?? "this event"}" as having a problem?`;
  const confirmed = await new Promise((resolve) => {
    if (tg?.showConfirm) tg.showConfirm(question, resolve);
    else resolve(window.confirm(question));
  });
  if (!confirmed) return;
  let text;
  try {
    const res = await fetch(`/api/events/${event.id}/report`, {
      method: "POST",
      headers: { authorization: `tma ${tg.initData}` },
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok) text = data.duplicate ? "You already reported this event." : "Thanks, reported.";
    else if (data.error === "not_a_member") text = "Only group members can report events.";
    else text = "Could not send the report. Try again.";
  } catch (err) {
    console.error("report failed", err);
    text = "Could not reach the server. Try again.";
  }
  if (tg?.showAlert) tg.showAlert(text);
  else window.alert(text);
}

// Opens the latest Telegram message for an event. Only group members can open it.
function openMessage(url) {
  if (!url) return;
  if (tg && url.startsWith("https://t.me/")) tg.openTelegramLink(url);
  else window.open(url, "_blank", "noopener");
}

// Add event: only inside Telegram, where the signed identity is available.
if (tg?.initData) $("add-event").hidden = false;
$("add-event").addEventListener("click", () => {
  $("add-form").hidden = false;
  $("add-url").focus();
});
$("add-close").addEventListener("click", () => {
  $("add-form").hidden = true;
});
// Online events have no location, so the location field is hidden for them.
$("add-online").addEventListener("change", () => {
  $("add-location-row").hidden = $("add-online").checked;
});

$("add-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const message = $("add-message");
  const button = $("add-submit");
  const online = $("add-online").checked;
  button.disabled = true;
  message.textContent = "Adding…";
  try {
    const res = await fetch("/api/events/manual", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `tma ${tg.initData}` },
      body: JSON.stringify({
        title: $("add-title").value.trim(),
        online,
        location: online ? "" : $("add-location").value.trim(),
        start: $("add-start").value,
        end: $("add-end").value,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok) {
      message.textContent = `Added: ${data.title ?? "event"}`;
      $("add-form").reset();
      $("add-location-row").hidden = false;
      refresh();
    } else {
      message.textContent = data.message ?? `Could not add the link (${res.status}).`;
    }
  } catch (err) {
    console.error("submit failed", err);
    message.textContent = "Could not reach the server. Try again.";
  } finally {
    button.disabled = false;
  }
});

$("online-btn").addEventListener("click", () => openPanel({ type: "online" }));
$("panel-close").addEventListener("click", () => {
  panelState = null;
  renderPanel();
});
$("support").addEventListener("click", () => {
  if (tg) tg.openLink(SUPPORT_URL);
  else window.open(SUPPORT_URL, "_blank", "noopener");
});

// Polling: every 25 s while the app is visible.
async function refresh() {
  try {
    const res = await fetch("/api/events", { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    state.events = data.events;
    state.groups = groupByLocation(data.events);
    state.updatedAt = Date.now();
    renderMarkers();
    renderOnlineButton();
    renderPanel();
  } catch (err) {
    console.error("refresh failed", err);
    $("status").textContent = "Could not load events. Retrying…";
  }
}

function showAge() {
  if (state.updatedAt === null) return;
  const seconds = Math.round((Date.now() - state.updatedAt) / 1000);
  $("status").textContent = `Updated ${formatAgo(seconds)}`;
}

let timer = null;
function startPolling() {
  if (timer === null) timer = setInterval(refresh, POLL_MS);
}
function stopPolling() {
  clearInterval(timer);
  timer = null;
}
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    stopPolling();
  } else {
    refresh();
    startPolling();
  }
});

refresh();
startPolling();
setInterval(showAge, 1000);
