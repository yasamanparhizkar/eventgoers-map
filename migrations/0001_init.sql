-- Initial schema, from PLAN.md section 4 (plus settings).

CREATE TABLE events (
  id                  INTEGER PRIMARY KEY,
  source_url          TEXT NOT NULL UNIQUE,
  title               TEXT,
  description         TEXT,
  start_at            INTEGER,              -- unix seconds, UTC
  end_at              INTEGER,              -- unix seconds, UTC
  venue_text          TEXT,                 -- raw location string; NULL for online-only
  lat                 REAL,                 -- NULL for online-only
  lng                 REAL,
  timezone            TEXT,
  registration_status TEXT NOT NULL DEFAULT 'unknown',  -- 'open' | 'waitlist' | 'closed' | 'unknown'
  is_online           INTEGER NOT NULL DEFAULT 0,
  online_platform     TEXT,                 -- 'zoom' | 'meet' | 'teams' | 'webex' | 'other' | NULL
  is_active           INTEGER NOT NULL DEFAULT 1,
  is_hidden           INTEGER NOT NULL DEFAULT 0,
  extracted_by        TEXT,                 -- 'jsonld' | 'meta'
  refreshed_at        INTEGER,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
);
CREATE INDEX events_active ON events(is_active, end_at);

CREATE TABLE event_messages (
  event_id         INTEGER NOT NULL REFERENCES events(id),
  chat_message_id  INTEGER NOT NULL,
  posted_at        INTEGER NOT NULL,
  PRIMARY KEY (event_id, chat_message_id)
);
CREATE INDEX event_messages_by_message ON event_messages(chat_message_id);

CREATE TABLE reports (
  id            INTEGER PRIMARY KEY,
  event_id      INTEGER NOT NULL REFERENCES events(id),
  created_at    INTEGER NOT NULL,
  reporter_hash TEXT NOT NULL,
  UNIQUE (event_id, reporter_hash)
);

CREATE TABLE geocode_cache (
  query       TEXT PRIMARY KEY,           -- normalized address
  lat         REAL,                       -- NULL when the geocoder found nothing
  lng         REAL,
  timezone    TEXT,
  display     TEXT,
  fetched_at  INTEGER NOT NULL
);

CREATE TABLE processed_urls (
  url          TEXT PRIMARY KEY,
  content_hash TEXT,
  status       TEXT NOT NULL,             -- 'ok' | 'no_date' | 'no_location' | 'fetch_error' | 'blocked' | ...
  checked_at   INTEGER NOT NULL
);

-- Small key/value store, e.g. the capacity warning flag.
CREATE TABLE settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
