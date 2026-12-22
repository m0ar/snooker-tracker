-- Atomic authenticated-read charging, canonical creation keys, and active-game reactivation bounds.
PRAGMA foreign_keys = ON;

-- A request is inserted only long enough for this trigger to make one serialized decision. Successful
-- requests charge both dimensions and delete their attempt row in the same statement; rejected
-- requests roll the insert back before either durable counter can change.
CREATE TABLE api_rate_limit_attempts (
  request_id TEXT PRIMARY KEY CHECK (length(request_id) = 36),
  resource TEXT NOT NULL CHECK (resource IN ('legacy', 'search', 'statistics')),
  account_key_hash TEXT NOT NULL CHECK (
    length(account_key_hash) = 64 AND account_key_hash NOT GLOB '*[^0-9a-f]*'
  ),
  ip_key_hash TEXT NOT NULL CHECK (
    length(ip_key_hash) = 64 AND ip_key_hash NOT GLOB '*[^0-9a-f]*'
  ),
  attempted_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > attempted_at),
  request_limit INTEGER NOT NULL CHECK (
    (resource = 'legacy' AND request_limit = 30)
    OR (resource IN ('search', 'statistics') AND request_limit = 120)
  )
);

CREATE TRIGGER api_rate_limit_atomic_charge
AFTER INSERT ON api_rate_limit_attempts
BEGIN
  SELECT CASE WHEN
    COALESCE((
      SELECT attempts FROM api_rate_limits
      WHERE scope = NEW.resource || '_account'
        AND key_hash = NEW.account_key_hash
        AND expires_at > NEW.attempted_at
    ), 0) >= NEW.request_limit
    OR COALESCE((
      SELECT attempts FROM api_rate_limits
      WHERE scope = NEW.resource || '_ip'
        AND key_hash = NEW.ip_key_hash
        AND expires_at > NEW.attempted_at
    ), 0) >= NEW.request_limit
  THEN RAISE(ABORT, 'api_rate_limit_exhausted') END;

  INSERT INTO api_rate_limits
    (scope, key_hash, attempts, window_started_at, expires_at)
  VALUES (
    NEW.resource || '_account', NEW.account_key_hash, 1, NEW.attempted_at, NEW.expires_at
  )
  ON CONFLICT (scope, key_hash) DO UPDATE SET
    attempts = CASE
      WHEN api_rate_limits.expires_at <= excluded.window_started_at THEN 1
      ELSE MIN(api_rate_limits.attempts + 1, 121)
    END,
    window_started_at = CASE
      WHEN api_rate_limits.expires_at <= excluded.window_started_at
        THEN excluded.window_started_at
      ELSE api_rate_limits.window_started_at
    END,
    expires_at = CASE
      WHEN api_rate_limits.expires_at <= excluded.window_started_at THEN excluded.expires_at
      ELSE api_rate_limits.expires_at
    END;

  INSERT INTO api_rate_limits
    (scope, key_hash, attempts, window_started_at, expires_at)
  VALUES (
    NEW.resource || '_ip', NEW.ip_key_hash, 1, NEW.attempted_at, NEW.expires_at
  )
  ON CONFLICT (scope, key_hash) DO UPDATE SET
    attempts = CASE
      WHEN api_rate_limits.expires_at <= excluded.window_started_at THEN 1
      ELSE MIN(api_rate_limits.attempts + 1, 121)
    END,
    window_started_at = CASE
      WHEN api_rate_limits.expires_at <= excluded.window_started_at
        THEN excluded.window_started_at
      ELSE api_rate_limits.window_started_at
    END,
    expires_at = CASE
      WHEN api_rate_limits.expires_at <= excluded.window_started_at THEN excluded.expires_at
      ELSE api_rate_limits.expires_at
    END;

  DELETE FROM api_rate_limits
  WHERE rowid IN (
    SELECT rowid FROM api_rate_limits
    WHERE expires_at <= NEW.attempted_at
    ORDER BY expires_at LIMIT 100
  );
  DELETE FROM api_rate_limit_attempts WHERE request_id = NEW.request_id;
END;

-- 0005 intentionally allowed historical null keys. Every newly inserted or changed nonnull key is a
-- canonical lowercase UUID v4 at the database boundary, including writes outside the HTTP API.
CREATE TRIGGER tracked_game_creation_key_insert_guard
BEFORE INSERT ON tracked_games
WHEN NEW.creation_key IS NOT NULL
BEGIN
  SELECT CASE WHEN
    length(NEW.creation_key) <> 36
    OR substr(NEW.creation_key, 9, 1) <> '-'
    OR substr(NEW.creation_key, 14, 1) <> '-'
    OR substr(NEW.creation_key, 19, 1) <> '-'
    OR substr(NEW.creation_key, 24, 1) <> '-'
    OR length(NEW.creation_key) - length(replace(NEW.creation_key, '-', '')) <> 4
    OR substr(NEW.creation_key, 15, 1) <> '4'
    OR substr(NEW.creation_key, 20, 1) NOT GLOB '[89ab]'
    OR replace(NEW.creation_key, '-', '') GLOB '*[^0-9a-f]*'
  THEN RAISE(ABORT, 'invalid_creation_key') END;
END;

CREATE TRIGGER tracked_game_creation_key_update_guard
BEFORE UPDATE OF creation_key ON tracked_games
WHEN NEW.creation_key IS NOT NULL
BEGIN
  SELECT CASE WHEN
    length(NEW.creation_key) <> 36
    OR substr(NEW.creation_key, 9, 1) <> '-'
    OR substr(NEW.creation_key, 14, 1) <> '-'
    OR substr(NEW.creation_key, 19, 1) <> '-'
    OR substr(NEW.creation_key, 24, 1) <> '-'
    OR length(NEW.creation_key) - length(replace(NEW.creation_key, '-', '')) <> 4
    OR substr(NEW.creation_key, 15, 1) <> '4'
    OR substr(NEW.creation_key, 20, 1) NOT GLOB '[89ab]'
    OR replace(NEW.creation_key, '-', '') GLOB '*[^0-9a-f]*'
  THEN RAISE(ABORT, 'invalid_creation_key') END;
END;

-- Completing a game frees capacity, but undoing its terminal event must reacquire capacity while the
-- UPDATE is serialized with creation and every other reactivation.
CREATE TRIGGER tracked_game_reactivation_guard
BEFORE UPDATE OF status ON tracked_games
WHEN OLD.status = 'completed' AND NEW.status = 'active'
BEGIN
  SELECT CASE WHEN (
    SELECT COUNT(*) FROM tracked_games
    WHERE creator_id = NEW.creator_id
      AND status = 'active'
      AND game_id <> OLD.game_id
  ) >= 5 THEN RAISE(ABORT, 'active_game_reactivation_limit') END;
END;
