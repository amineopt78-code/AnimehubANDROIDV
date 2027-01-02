-- AZ Shield central release policy. Safe to apply more than once.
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
