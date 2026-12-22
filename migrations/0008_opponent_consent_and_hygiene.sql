-- Opponent consent, rejected-creation cost bounds, and bounded session retention.
PRAGMA foreign_keys = ON;

-- Every pre-migration row deliberately remains unaccepted. New invitations are also pending until the
-- immutable second participant accepts through the authenticated endpoint.
ALTER TABLE tracked_games ADD COLUMN opponent_accepted_at INTEGER
  CHECK (
    opponent_accepted_at IS NULL
    OR (typeof(opponent_accepted_at) = 'integer' AND opponent_accepted_at >= created_at)
  );

CREATE INDEX tracked_games_pending_opponent_idx
  ON tracked_games (player_two_id, created_at DESC, game_id)
  WHERE opponent_accepted_at IS NULL;

CREATE TRIGGER tracked_game_acceptance_immutable
BEFORE UPDATE OF opponent_accepted_at ON tracked_games
WHEN OLD.opponent_accepted_at IS NOT NULL
  AND NEW.opponent_accepted_at IS NOT OLD.opponent_accepted_at
BEGIN
  SELECT RAISE(ABORT, 'opponent_acceptance_immutable');
END;

CREATE TRIGGER tracked_game_identity_immutable
BEFORE UPDATE OF creator_id, player_one_id, player_one_username,
  player_two_id, player_two_username, creation_key, creation_ip_hash, creation_account_hash
ON tracked_games
WHEN NEW.creator_id IS NOT OLD.creator_id
  OR NEW.player_one_id IS NOT OLD.player_one_id
  OR NEW.player_one_username IS NOT OLD.player_one_username
  OR NEW.player_two_id IS NOT OLD.player_two_id
  OR NEW.player_two_username IS NOT OLD.player_two_username
  OR NEW.creation_key IS NOT OLD.creation_key
  OR NEW.creation_ip_hash IS NOT OLD.creation_ip_hash
  OR NEW.creation_account_hash IS NOT OLD.creation_account_hash
BEGIN
  SELECT RAISE(ABORT, 'tracked_game_identity_immutable');
END;

-- Defense in depth at the database boundary: application saves also include this state in their
-- compare-and-swap predicate, but no gameplay/result mutation may bypass consent.
CREATE TRIGGER tracked_game_unaccepted_gameplay_guard
BEFORE UPDATE OF events_json, state_json, revision, status,
  player_one_score, player_two_score, winner_slot, winner_id,
  player_one_longest_pot_chain, player_two_longest_pot_chain,
  player_one_highest_break, player_two_highest_break, completed_at
ON tracked_games
WHEN OLD.opponent_accepted_at IS NULL
BEGIN
  SELECT RAISE(ABORT, 'opponent_acceptance_required');
END;

-- A request-attempt gate is separate from successful-creation quotas. It is charged before
-- idempotency/user lookups and limits both one account and one trusted address to 60 attempts/15m.
CREATE TABLE tracked_game_request_limits (
  scope TEXT NOT NULL CHECK (scope IN ('ip', 'account')),
  key_hash TEXT NOT NULL CHECK (
    length(key_hash) = 64 AND key_hash NOT GLOB '*[^0-9a-f]*'
  ),
  attempts INTEGER NOT NULL CHECK (attempts BETWEEN 1 AND 61),
  window_started_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > window_started_at),
  PRIMARY KEY (scope, key_hash)
);
CREATE INDEX tracked_game_request_limits_expires_at_idx
  ON tracked_game_request_limits (expires_at);

CREATE TABLE tracked_game_request_attempts (
  request_id TEXT PRIMARY KEY CHECK (length(request_id) = 36),
  account_key_hash TEXT NOT NULL CHECK (
    length(account_key_hash) = 64 AND account_key_hash NOT GLOB '*[^0-9a-f]*'
  ),
  ip_key_hash TEXT NOT NULL CHECK (
    length(ip_key_hash) = 64 AND ip_key_hash NOT GLOB '*[^0-9a-f]*'
  ),
  attempted_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > attempted_at)
);

CREATE TRIGGER tracked_game_request_atomic_charge
AFTER INSERT ON tracked_game_request_attempts
BEGIN
  SELECT CASE WHEN
    COALESCE((
      SELECT attempts FROM tracked_game_request_limits
      WHERE scope = 'account' AND key_hash = NEW.account_key_hash
        AND expires_at > NEW.attempted_at
    ), 0) >= 60
    OR COALESCE((
      SELECT attempts FROM tracked_game_request_limits
      WHERE scope = 'ip' AND key_hash = NEW.ip_key_hash
        AND expires_at > NEW.attempted_at
    ), 0) >= 60
  THEN RAISE(ABORT, 'tracked_game_request_limit_exhausted') END;

  INSERT INTO tracked_game_request_limits
    (scope, key_hash, attempts, window_started_at, expires_at)
  VALUES ('account', NEW.account_key_hash, 1, NEW.attempted_at, NEW.expires_at)
  ON CONFLICT (scope, key_hash) DO UPDATE SET
    attempts = CASE WHEN tracked_game_request_limits.expires_at <= excluded.window_started_at
      THEN 1 ELSE MIN(tracked_game_request_limits.attempts + 1, 61) END,
    window_started_at = CASE
      WHEN tracked_game_request_limits.expires_at <= excluded.window_started_at
        THEN excluded.window_started_at ELSE tracked_game_request_limits.window_started_at END,
    expires_at = CASE WHEN tracked_game_request_limits.expires_at <= excluded.window_started_at
      THEN excluded.expires_at ELSE tracked_game_request_limits.expires_at END;

  INSERT INTO tracked_game_request_limits
    (scope, key_hash, attempts, window_started_at, expires_at)
  VALUES ('ip', NEW.ip_key_hash, 1, NEW.attempted_at, NEW.expires_at)
  ON CONFLICT (scope, key_hash) DO UPDATE SET
    attempts = CASE WHEN tracked_game_request_limits.expires_at <= excluded.window_started_at
      THEN 1 ELSE MIN(tracked_game_request_limits.attempts + 1, 61) END,
    window_started_at = CASE
      WHEN tracked_game_request_limits.expires_at <= excluded.window_started_at
        THEN excluded.window_started_at ELSE tracked_game_request_limits.window_started_at END,
    expires_at = CASE WHEN tracked_game_request_limits.expires_at <= excluded.window_started_at
      THEN excluded.expires_at ELSE tracked_game_request_limits.expires_at END;

  DELETE FROM tracked_game_request_limits
  WHERE rowid IN (
    SELECT rowid FROM tracked_game_request_limits
    WHERE expires_at <= NEW.attempted_at
    ORDER BY expires_at, scope, key_hash LIMIT 100
  );
  DELETE FROM tracked_game_request_attempts WHERE request_id = NEW.request_id;
END;

-- Keep the just-inserted token and at most the nine newest other tokens. The tie-break makes
-- same-second and concurrent-ish inserts deterministic.
CREATE TRIGGER sessions_active_cap
AFTER INSERT ON sessions
BEGIN
  DELETE FROM sessions
  WHERE token_hash IN (
    SELECT token_hash FROM sessions
    WHERE user_id = NEW.user_id AND token_hash <> NEW.token_hash
    ORDER BY created_at DESC, token_hash DESC
    LIMIT -1 OFFSET 9
  );
END;
