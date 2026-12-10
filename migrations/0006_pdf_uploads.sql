CREATE TABLE IF NOT EXISTS pdf_uploads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  document_id TEXT NOT NULL,
  key TEXT NOT NULL UNIQUE,
  size INTEGER NOT NULL,
  content_type TEXT NOT NULL,
  ip TEXT NOT NULL DEFAULT 'unknown',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_pdf_uploads_document ON pdf_uploads (document_id);
CREATE INDEX IF NOT EXISTS idx_pdf_uploads_created ON pdf_uploads (created_at DESC);
