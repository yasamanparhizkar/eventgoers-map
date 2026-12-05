-- Events added from the Mini App, without a group message. NULL for events from group posts.
ALTER TABLE events ADD COLUMN submitted_at INTEGER;

-- Rate limit for Mini App submissions. user_hash is the salted hash of the Telegram user id.
CREATE TABLE submissions (
  user_hash  TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX submissions_by_user ON submissions(user_hash, created_at);
