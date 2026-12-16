CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT INTO messages (name, text) VALUES
  ('Rey', 'First message from the edge!'),
  ('Demo', 'D1 + Workers = serverless SQLite');

CREATE TABLE IF NOT EXISTS groovyrey_comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL DEFAULT 'Anonymous',
  text TEXT NOT NULL,
  ip TEXT NOT NULL DEFAULT 'unknown',
  country TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_comments_created ON groovyrey_comments (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_comments_ip_created ON groovyrey_comments (ip, created_at);

CREATE TABLE IF NOT EXISTS rate_limits (
  ip TEXT NOT NULL,
  key TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 1,
  window_start INTEGER NOT NULL,
  PRIMARY KEY (ip, key)
);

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

CREATE TABLE IF NOT EXISTS community_post_reactions (
  post_id INTEGER NOT NULL,
  user_id TEXT NOT NULL,
  reaction TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (post_id, user_id),
  FOREIGN KEY (post_id) REFERENCES community_posts(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_community_post_reactions_post_id
  ON community_post_reactions(post_id);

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

CREATE TABLE IF NOT EXISTS community_comment_reactions (
  comment_id INTEGER NOT NULL,
  user_id TEXT NOT NULL,
  reaction TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (comment_id, user_id),
  FOREIGN KEY (comment_id) REFERENCES community_comments(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_community_comment_reactions_comment_id
  ON community_comment_reactions(comment_id);
