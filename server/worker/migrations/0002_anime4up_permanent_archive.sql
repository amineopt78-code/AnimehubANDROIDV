-- Add a permanent last-known-good archive for Anime4up episode servers.
-- Apply this migration to the same D1 database bound as env.DB before deploying worker.js.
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
