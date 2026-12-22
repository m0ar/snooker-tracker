-- Games between a user and another user or a named guest. Player 0 breaks off.
-- The result columns are null until the game is finished.
CREATE TABLE matches (
  game_id TEXT PRIMARY KEY,
  created_by TEXT NOT NULL REFERENCES users (id),
  player0_user_id TEXT REFERENCES users (id),
  player0_guest_name TEXT,
  -- Lowercased guest name, for grouping
  player0_guest_key TEXT,
  player1_user_id TEXT REFERENCES users (id),
  player1_guest_name TEXT,
  player1_guest_key TEXT,
  created_at INTEGER NOT NULL,
  completed_at INTEGER,
  winner INTEGER CHECK (winner IN (0, 1)),
  player0_score INTEGER,
  player1_score INTEGER,
  -- Longest break is in consecutive pots, highest break in points
  player0_longest_break INTEGER,
  player1_longest_break INTEGER,
  player0_highest_break INTEGER,
  player1_highest_break INTEGER,
  -- Each player is either a user or a guest
  CHECK ((player0_user_id IS NULL) <> (player0_guest_name IS NULL)),
  CHECK ((player1_user_id IS NULL) <> (player1_guest_name IS NULL)),
  CHECK ((player0_guest_name IS NULL) = (player0_guest_key IS NULL)),
  CHECK ((player1_guest_name IS NULL) = (player1_guest_key IS NULL)),
  -- The creator plays, against somebody else
  CHECK (created_by IS player0_user_id OR created_by IS player1_user_id),
  CHECK (player0_user_id IS NOT player1_user_id),
  -- A result is recorded in full or not at all
  CHECK (
    (completed_at IS NULL) = (winner IS NULL)
    AND (completed_at IS NULL) = (player0_score IS NULL)
    AND (completed_at IS NULL) = (player1_score IS NULL)
    AND (completed_at IS NULL) = (player0_longest_break IS NULL)
    AND (completed_at IS NULL) = (player1_longest_break IS NULL)
    AND (completed_at IS NULL) = (player0_highest_break IS NULL)
    AND (completed_at IS NULL) = (player1_highest_break IS NULL)
  )
);

CREATE INDEX matches_player0_finished ON matches (player0_user_id, completed_at)
  WHERE completed_at IS NOT NULL;
CREATE INDEX matches_player1_finished ON matches (player1_user_id, completed_at)
  WHERE completed_at IS NOT NULL;
