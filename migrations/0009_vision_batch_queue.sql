CREATE TABLE IF NOT EXISTS vision_batch_tickets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id TEXT NOT NULL UNIQUE,
  client_id TEXT NOT NULL DEFAULT '',
  document_id TEXT NOT NULL,
  batch_index INTEGER NOT NULL DEFAULT 0,
  page_count INTEGER NOT NULL DEFAULT 0,
  first_page INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'queued',
  lease_expires_at INTEGER,
  last_seen_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_vision_batch_status_id ON vision_batch_tickets (status, id);
CREATE INDEX IF NOT EXISTS idx_vision_batch_created ON vision_batch_tickets (created_at DESC);
