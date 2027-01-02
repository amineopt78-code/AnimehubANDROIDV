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
