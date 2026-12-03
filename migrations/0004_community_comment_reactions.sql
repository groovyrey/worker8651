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
