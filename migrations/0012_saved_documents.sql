CREATE TABLE IF NOT EXISTS saved_documents (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  original_name TEXT NOT NULL,
  description TEXT,
  visibility TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('public', 'private')),
  pages INTEGER NOT NULL DEFAULT 0,
  tokens INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_saved_documents_user ON saved_documents (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_saved_documents_public ON saved_documents (visibility, created_at DESC);

CREATE TABLE IF NOT EXISTS saved_document_pages (
  document_id TEXT NOT NULL,
  page_number INTEGER NOT NULL,
  text TEXT NOT NULL,
  PRIMARY KEY (document_id, page_number),
  FOREIGN KEY (document_id) REFERENCES saved_documents(id) ON DELETE CASCADE
);
