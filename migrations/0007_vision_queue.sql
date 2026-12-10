CREATE TABLE IF NOT EXISTS vision_queue_tickets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id TEXT NOT NULL UNIQUE,
  document_id TEXT NOT NULL,
  page_number INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  lease_expires_at INTEGER,
  last_seen_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_vision_queue_status_id ON vision_queue_tickets (status, id);
CREATE INDEX IF NOT EXISTS idx_vision_queue_created ON vision_queue_tickets (created_at DESC);
