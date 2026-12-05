-- Retry queue for pages that could not be fetched (rate limited or temporarily unreachable).
ALTER TABLE processed_urls ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE processed_urls ADD COLUMN next_check_at INTEGER;   -- NULL = nothing scheduled
CREATE INDEX processed_urls_due ON processed_urls(next_check_at);

-- Messages that linked a page which has not been fetched yet. Linked when the retry succeeds.
CREATE TABLE pending_messages (
  url             TEXT NOT NULL,
  chat_message_id INTEGER NOT NULL,
  posted_at       INTEGER NOT NULL,
  PRIMARY KEY (url, chat_message_id)
);
CREATE INDEX pending_messages_by_message ON pending_messages(chat_message_id);
