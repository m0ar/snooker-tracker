-- Deterministically bring pre-cap session data under the ten-session retention bound.
PRAGMA foreign_keys = ON;

-- Migration 0008 caps future inserts but deliberately cannot retroactively fire for existing rows.
-- Rank every user's sessions using the same stable ordering as the insert trigger and remove all but
-- the newest ten. Expiry is intentionally not special here: bounded authentication cleanup retains
-- its existing responsibility for removing expired sessions.
DELETE FROM sessions
WHERE token_hash IN (
  SELECT token_hash
  FROM (
    SELECT
      token_hash,
      ROW_NUMBER() OVER (
        PARTITION BY user_id
        ORDER BY created_at DESC, token_hash DESC
      ) AS retention_rank
    FROM sessions
  ) AS ranked_sessions
  WHERE retention_rank > 10
);

-- Keep a newly issued current token and the nine newest other tokens. Replacing the trigger makes
-- the post-migration policy explicit and preserves deterministic tie-breaking and current-token
-- retention for every future insert.
DROP TRIGGER IF EXISTS sessions_active_cap;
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
