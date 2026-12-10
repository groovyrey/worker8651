CREATE TABLE IF NOT EXISTS pdf_pages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  document_id TEXT NOT NULL,
  page_number INTEGER NOT NULL,
  source TEXT NOT NULL DEFAULT 'vision',
  text TEXT NOT NULL,
  model TEXT,
  stored_key TEXT,
  ip TEXT NOT NULL DEFAULT 'unknown',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_pdf_pages_document ON pdf_pages (document_id, page_number);
CREATE INDEX IF NOT EXISTS idx_pdf_pages_created ON pdf_pages (created_at DESC);
