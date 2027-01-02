-- Idempotent D1 migration: expand accepted episode server types without losing cached rows.
CREATE TABLE IF NOT EXISTS episode_servers_migrating (
 id INTEGER PRIMARY KEY AUTOINCREMENT, anime_id INTEGER NOT NULL, episode_number REAL NOT NULL,
 server_type TEXT NOT NULL CHECK(server_type IN ('PD','MF','MF2','GOFILE','STREAMWISH','VIDHIDE')), quality TEXT NOT NULL DEFAULT '',
 original_url TEXT NOT NULL, resolved_url TEXT, resolved_at TEXT, anime_path TEXT NOT NULL,
 source_episode_id TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
 UNIQUE(anime_id,episode_number,server_type,quality,original_url)
);
INSERT OR IGNORE INTO episode_servers_migrating
 (id,anime_id,episode_number,server_type,quality,original_url,resolved_url,resolved_at,anime_path,source_episode_id,created_at,updated_at)
 SELECT id,anime_id,episode_number,server_type,quality,original_url,resolved_url,resolved_at,anime_path,source_episode_id,created_at,updated_at
 FROM episode_servers;
DROP TABLE episode_servers;
ALTER TABLE episode_servers_migrating RENAME TO episode_servers;
CREATE INDEX IF NOT EXISTS episode_servers_lookup ON episode_servers(anime_id,episode_number,server_type);
CREATE INDEX IF NOT EXISTS episode_servers_updated ON episode_servers(updated_at);
