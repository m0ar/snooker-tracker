-- Creator-scoped idempotency, durable application throttles, and tracked-game creation bounds.
-- Existing rows remain valid because creation metadata is nullable.
PRAGMA foreign_keys = ON;

ALTER TABLE tracked_games ADD COLUMN creation_key TEXT
  CHECK (creation_key IS NULL OR length(creation_key) = 36);
ALTER TABLE tracked_games ADD COLUMN creation_ip_hash TEXT
  CHECK (creation_ip_hash IS NULL OR length(creation_ip_hash) = 64);
ALTER TABLE tracked_games ADD COLUMN creation_account_hash TEXT
  CHECK (creation_account_hash IS NULL OR length(creation_account_hash) = 64);

CREATE UNIQUE INDEX tracked_games_creator_creation_key_idx
  ON tracked_games (creator_id, creation_key)
  WHERE creation_key IS NOT NULL;
CREATE INDEX tracked_games_creator_active_idx
  ON tracked_games (creator_id, status, created_at DESC);

-- Fixed-window API read limits. Both account and trusted-address keys are SHA-256 digests.
CREATE TABLE api_rate_limits (
  scope TEXT NOT NULL CHECK (scope IN (
    'legacy_ip', 'legacy_account',
    'search_ip', 'search_account',
    'statistics_ip', 'statistics_account'
  )),
  key_hash TEXT NOT NULL CHECK (length(key_hash) = 64),
  attempts INTEGER NOT NULL CHECK (attempts BETWEEN 1 AND 121),
  window_started_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > window_started_at),
  PRIMARY KEY (scope, key_hash)
);
CREATE INDEX api_rate_limits_expires_at_idx ON api_rate_limits (expires_at);

-- Creation counters are maintained by triggers so a successful tracked row and its charges are
-- one SQLite statement. Failed unique-key retries do not run the AFTER trigger.
CREATE TABLE tracked_game_creation_limits (
  scope TEXT NOT NULL CHECK (scope IN ('ip', 'account')),
  key_hash TEXT NOT NULL CHECK (length(key_hash) = 64),
  attempts INTEGER NOT NULL CHECK (attempts BETWEEN 1 AND 31),
  window_started_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > window_started_at),
  PRIMARY KEY (scope, key_hash)
);
CREATE INDEX tracked_game_creation_limits_expires_at_idx
  ON tracked_game_creation_limits (expires_at);

CREATE TRIGGER tracked_game_creation_guard
BEFORE INSERT ON tracked_games
WHEN NEW.creation_key IS NOT NULL
BEGIN
  SELECT CASE
    WHEN NEW.creation_ip_hash IS NULL OR length(NEW.creation_ip_hash) <> 64
      OR NEW.creation_ip_hash GLOB '*[^0-9a-f]*'
    THEN RAISE(ABORT, 'invalid_creation_ip_hash')
  END;
  SELECT CASE
    WHEN NEW.creation_account_hash IS NULL OR length(NEW.creation_account_hash) <> 64
      OR NEW.creation_account_hash GLOB '*[^0-9a-f]*'
    THEN RAISE(ABORT, 'invalid_creation_account_hash')
  END;
  SELECT CASE WHEN (
    SELECT COUNT(*) FROM tracked_games
    WHERE creator_id = NEW.creator_id AND status = 'active'
  ) >= 5 THEN RAISE(ABORT, 'active_game_limit') END;
  SELECT CASE WHEN COALESCE((
    SELECT attempts FROM tracked_game_creation_limits
    WHERE scope = 'ip' AND key_hash = NEW.creation_ip_hash
      AND expires_at > CAST(NEW.created_at / 1000 AS INTEGER)
  ), 0) >= 30 THEN RAISE(ABORT, 'creation_ip_rate_limit') END;
  SELECT CASE WHEN COALESCE((
    SELECT attempts FROM tracked_game_creation_limits
    WHERE scope = 'account' AND key_hash = NEW.creation_account_hash
      AND expires_at > CAST(NEW.created_at / 1000 AS INTEGER)
  ), 0) >= 10 THEN RAISE(ABORT, 'creation_account_rate_limit') END;
END;

CREATE TRIGGER tracked_game_creation_charge
AFTER INSERT ON tracked_games
WHEN NEW.creation_key IS NOT NULL
BEGIN
  INSERT INTO tracked_game_creation_limits
    (scope, key_hash, attempts, window_started_at, expires_at)
  VALUES ('ip', NEW.creation_ip_hash, 1, CAST(NEW.created_at / 1000 AS INTEGER),
          CAST(NEW.created_at / 1000 AS INTEGER) + 900)
  ON CONFLICT (scope, key_hash) DO UPDATE SET
    attempts = CASE
      WHEN expires_at <= excluded.window_started_at THEN 1
      ELSE MIN(attempts + 1, 31)
    END,
    window_started_at = CASE
      WHEN expires_at <= excluded.window_started_at THEN excluded.window_started_at
      ELSE window_started_at
    END,
    expires_at = CASE
      WHEN expires_at <= excluded.window_started_at THEN excluded.expires_at
      ELSE expires_at
    END;
  INSERT INTO tracked_game_creation_limits
    (scope, key_hash, attempts, window_started_at, expires_at)
  VALUES ('account', NEW.creation_account_hash, 1, CAST(NEW.created_at / 1000 AS INTEGER),
          CAST(NEW.created_at / 1000 AS INTEGER) + 900)
  ON CONFLICT (scope, key_hash) DO UPDATE SET
    attempts = CASE
      WHEN expires_at <= excluded.window_started_at THEN 1
      ELSE MIN(attempts + 1, 31)
    END,
    window_started_at = CASE
      WHEN expires_at <= excluded.window_started_at THEN excluded.window_started_at
      ELSE window_started_at
    END,
    expires_at = CASE
      WHEN expires_at <= excluded.window_started_at THEN excluded.expires_at
      ELSE expires_at
    END;
  DELETE FROM tracked_game_creation_limits
  WHERE rowid IN (
    SELECT rowid FROM tracked_game_creation_limits
    WHERE expires_at <= CAST(NEW.created_at / 1000 AS INTEGER)
    ORDER BY expires_at LIMIT 100
  );
END;
