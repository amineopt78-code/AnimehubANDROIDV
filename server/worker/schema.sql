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
