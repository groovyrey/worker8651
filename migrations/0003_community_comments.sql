CREATE TABLE IF NOT EXISTS community_comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  post_id INTEGER NOT NULL,
  parent_id INTEGER,
  author_id TEXT NOT NULL,
  author_name TEXT NOT NULL DEFAULT 'LCCian',
  author_photo_url TEXT,
  text TEXT NOT NULL,
  ip TEXT NOT NULL DEFAULT 'unknown',
  country TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (post_id) REFERENCES community_posts(id) ON DELETE CASCADE,
  FOREIGN KEY (parent_id) REFERENCES community_comments(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_community_comments_post ON community_comments (post_id, id);
CREATE INDEX IF NOT EXISTS idx_community_comments_parent ON community_comments (parent_id);
