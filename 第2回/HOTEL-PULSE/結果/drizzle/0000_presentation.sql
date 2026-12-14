CREATE TABLE IF NOT EXISTS presentation_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  revision INTEGER NOT NULL DEFAULT 0,
  show_id TEXT,
  started_at_ms INTEGER,
  payload_json TEXT,
  updated_at_ms INTEGER NOT NULL DEFAULT 0,
  CHECK (
    (show_id IS NULL AND started_at_ms IS NULL AND payload_json IS NULL) OR
    (show_id IS NOT NULL AND started_at_ms IS NOT NULL AND payload_json IS NOT NULL)
  )
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS presentation_requests (
  request_id TEXT PRIMARY KEY NOT NULL,
  request_hash TEXT NOT NULL
);
--> statement-breakpoint
INSERT OR IGNORE INTO presentation_state (id) VALUES (1);
