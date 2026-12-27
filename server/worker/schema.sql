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
