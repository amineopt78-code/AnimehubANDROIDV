CREATE TABLE IF NOT EXISTS subtitles (
  key TEXT PRIMARY KEY, anime_id INTEGER NOT NULL, episode REAL NOT NULL,
  format TEXT NOT NULL, checksum TEXT NOT NULL, path TEXT NOT NULL, size INTEGER NOT NULL,
  rank INTEGER NOT NULL, meta TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS subtitles_anime ON subtitles (anime_id, episode);
CREATE INDEX IF NOT EXISTS subtitles_updated ON subtitles (updated_at);
CREATE INDEX IF NOT EXISTS subtitles_path ON subtitles (path);
-- كل ملف محجوز أو مرفوع، ومجموعه محفوظ في totals حتى لا نمسح الجدول عند كل رفع.
CREATE TABLE IF NOT EXISTS blobs (path TEXT PRIMARY KEY, size INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS totals (id INTEGER PRIMARY KEY CHECK (id = 1), bytes INTEGER NOT NULL, storage TEXT);
INSERT OR IGNORE INTO totals (id, bytes) VALUES (1, 0);
CREATE TRIGGER IF NOT EXISTS blobs_add AFTER INSERT ON blobs BEGIN UPDATE totals SET bytes = bytes + NEW.size; END;
CREATE TRIGGER IF NOT EXISTS blobs_del AFTER DELETE ON blobs BEGIN UPDATE totals SET bytes = bytes - OLD.size; END;
CREATE TABLE IF NOT EXISTS uploads (month TEXT PRIMARY KEY, n INTEGER NOT NULL);
-- يستعمل فقط عند التخزين داخل D1 (دون R2).
CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, bytes BLOB NOT NULL);

-- Independent metadata cache for video servers; subtitles table remains unchanged.
-- Shared GoFile account session survives Cloudflare isolate/colo changes.
CREATE TABLE IF NOT EXISTS gofile_sessions (
 id INTEGER PRIMARY KEY CHECK(id = 1),
 token TEXT NOT NULL,
 expires_at TEXT NOT NULL,
 updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS episode_servers (
 id INTEGER PRIMARY KEY AUTOINCREMENT, anime_id INTEGER NOT NULL, episode_number REAL NOT NULL,
 server_type TEXT NOT NULL CHECK(server_type IN ('PD','MF','MF2','GOFILE','STREAMWISH','VIDHIDE')), quality TEXT NOT NULL DEFAULT '',
 original_url TEXT NOT NULL, resolved_url TEXT, resolved_at TEXT, anime_path TEXT NOT NULL,
 source_episode_id TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
 UNIQUE(anime_id,episode_number,server_type,quality,original_url)
);
CREATE INDEX IF NOT EXISTS episode_servers_lookup ON episode_servers(anime_id,episode_number,server_type);
CREATE INDEX IF NOT EXISTS episode_servers_updated ON episode_servers(updated_at);
CREATE TABLE IF NOT EXISTS episode_server_fetches (
 anime_id INTEGER NOT NULL, episode_number REAL NOT NULL, anime_path TEXT NOT NULL,
 source_episode_id TEXT NOT NULL, checked_at TEXT NOT NULL, PRIMARY KEY(anime_id,episode_number)
);

-- روابط MegaMax المستخرجة من Anime4up، مستقلة عن كاش AnimeWitcher حتى لا يمسحها تحديثه.
CREATE TABLE IF NOT EXISTS anime4up_episode_servers (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 anime_id INTEGER NOT NULL,
 episode_number REAL NOT NULL,
 quality TEXT NOT NULL DEFAULT '',
 original_url TEXT NOT NULL,
 resolved_url TEXT NOT NULL,
 referer TEXT NOT NULL DEFAULT '',
 source_episode_url TEXT NOT NULL,
 created_at TEXT NOT NULL,
 updated_at TEXT NOT NULL,
 UNIQUE(anime_id, episode_number, quality, original_url)
);
CREATE INDEX IF NOT EXISTS anime4up_episode_servers_lookup
 ON anime4up_episode_servers(anime_id, episode_number, updated_at);

-- Permanent last-known-good backup for Anime4up. Unlike the 24h hot cache,
-- this table is never cleared on refresh failure or by TTL expiry.
CREATE TABLE IF NOT EXISTS anime4up_episode_servers_archive (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 anime_id INTEGER NOT NULL,
 episode_number REAL NOT NULL,
 quality TEXT NOT NULL,
 original_url TEXT NOT NULL,
 resolved_url TEXT NOT NULL,
 referer TEXT NOT NULL DEFAULT '',
 source_episode_url TEXT NOT NULL,
 created_at TEXT NOT NULL,
 updated_at TEXT NOT NULL,
 UNIQUE(anime_id, episode_number, quality)
);
CREATE INDEX IF NOT EXISTS anime4up_episode_servers_archive_lookup
 ON anime4up_episode_servers_archive(anime_id, episode_number, updated_at);


-- Global AnimeZenKora character hearts. One vote per app installation and character.
CREATE TABLE IF NOT EXISTS character_heart_counts (
  character_id INTEGER PRIMARY KEY,
  heart_count INTEGER NOT NULL DEFAULT 0 CHECK (heart_count >= 0),
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS character_heart_votes (
  character_id INTEGER NOT NULL,
  install_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (character_id, install_id)
);
CREATE INDEX IF NOT EXISTS character_heart_votes_install
  ON character_heart_votes(install_id);
CREATE TRIGGER IF NOT EXISTS character_heart_vote_add
AFTER INSERT ON character_heart_votes
BEGIN
  UPDATE character_heart_counts
  SET heart_count = heart_count + 1, updated_at = NEW.created_at
  WHERE character_id = NEW.character_id;
END;
CREATE TRIGGER IF NOT EXISTS character_heart_vote_remove
AFTER DELETE ON character_heart_votes
BEGIN
  UPDATE character_heart_counts
  SET heart_count = MAX(0, heart_count - 1), updated_at = datetime('now')
  WHERE character_id = OLD.character_id;
END;

 
-- User accounts and authenticated viewing-time totals.
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name TEXT NOT NULL,
  avatar_url TEXT NOT NULL DEFAULT '',
  auth_provider TEXT NOT NULL DEFAULT 'password' CHECK(auth_provider IN ('password','google')),
  password_salt TEXT,
  password_hash TEXT,
  google_sub TEXT UNIQUE,
  total_watch_seconds INTEGER NOT NULL DEFAULT 0 CHECK(total_watch_seconds >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS user_sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS user_sessions_user ON user_sessions(user_id);
CREATE INDEX IF NOT EXISTS user_sessions_expiry ON user_sessions(expires_at);


-- User-generated social features: completed episodes, favorites/library, avatars and comments.
CREATE TABLE IF NOT EXISTS user_completed_episodes (
  user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  anime_id TEXT NOT NULL,
  episode_number TEXT NOT NULL,
  completed_at TEXT NOT NULL,
  PRIMARY KEY(user_id,anime_id,episode_number)
);
CREATE INDEX IF NOT EXISTS user_completed_episodes_user ON user_completed_episodes(user_id);
CREATE TABLE IF NOT EXISTS user_anime_lists (
  user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('favorite','library')),
  anime_id TEXT NOT NULL,
  anime_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(user_id,kind,anime_id)
);
CREATE INDEX IF NOT EXISTS user_anime_lists_user ON user_anime_lists(user_id,kind,created_at);
CREATE TABLE IF NOT EXISTS episode_comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  anime_id TEXT NOT NULL,
  episode_number TEXT NOT NULL,
  author_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body TEXT NOT NULL CHECK(length(body) BETWEEN 1 AND 1000),
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS episode_comments_lookup ON episode_comments(anime_id,episode_number,id);
CREATE INDEX IF NOT EXISTS episode_comments_author ON episode_comments(author_id,created_at);
CREATE TABLE IF NOT EXISTS user_avatars (
  user_id TEXT PRIMARY KEY REFERENCES users(user_id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  mime TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS episode_comment_replies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  comment_id INTEGER NOT NULL REFERENCES episode_comments(id) ON DELETE CASCADE,
  anime_id TEXT NOT NULL,
  episode_number TEXT NOT NULL,
  author_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body TEXT NOT NULL CHECK(length(body) BETWEEN 1 AND 1000),
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS episode_comment_replies_lookup
  ON episode_comment_replies(anime_id,episode_number,comment_id,id);
CREATE INDEX IF NOT EXISTS episode_comment_replies_author
  ON episode_comment_replies(author_id,created_at);

CREATE TABLE IF NOT EXISTS episode_comment_flags (comment_id INTEGER PRIMARY KEY REFERENCES episode_comments(id) ON DELETE CASCADE,is_spoiler INTEGER NOT NULL DEFAULT 0 CHECK(is_spoiler IN (0,1)));

-- Per-account watch progress, synced between signed-in devices.
CREATE TABLE IF NOT EXISTS user_watch_history (
  user_id TEXT PRIMARY KEY REFERENCES users(user_id) ON DELETE CASCADE,
  history_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL
);

-- AZ Shield: central release policy. Enforcement stays disabled until Android attestation is verified server-side.
CREATE TABLE IF NOT EXISTS az_shield_policy (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0,1)),
  emergency_disabled INTEGER NOT NULL DEFAULT 0 CHECK (emergency_disabled IN (0,1)),
  minimum_version TEXT NOT NULL DEFAULT '',
  policy_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL
);
INSERT OR IGNORE INTO az_shield_policy (id, enabled, emergency_disabled, minimum_version, policy_json, updated_at)
VALUES (1, 0, 0, '', '{}', datetime('now'));
