CREATE TABLE IF NOT EXISTS community_posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  author_id TEXT NOT NULL,
  author_name TEXT NOT NULL DEFAULT 'LCCian',
  author_photo_url TEXT,
  text TEXT NOT NULL,
  ip TEXT NOT NULL DEFAULT 'unknown',
  country TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_community_posts_created ON community_posts (id DESC);
CREATE INDEX IF NOT EXISTS idx_community_posts_author ON community_posts (author_id);
