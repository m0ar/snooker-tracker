-- Durable, server-derived result columns for authoritative tracked games.
-- Existing completed rows are backfilled from their replay-derived state and event log;
-- updated_at is the best available historical completion time for those rows.
PRAGMA foreign_keys = ON;

ALTER TABLE tracked_games RENAME TO tracked_games_before_results;

CREATE TABLE tracked_games (
  game_id TEXT PRIMARY KEY NOT NULL,
  creator_id TEXT NOT NULL,
  player_one_id TEXT NOT NULL,
  player_one_username TEXT NOT NULL CHECK (length(player_one_username) BETWEEN 3 AND 32),
  player_two_id TEXT NOT NULL,
  player_two_username TEXT NOT NULL CHECK (length(player_two_username) BETWEEN 3 AND 32),
  events_json TEXT NOT NULL CHECK (json_valid(events_json) AND json_type(events_json) = 'array'),
  state_json TEXT NOT NULL CHECK (json_valid(state_json) AND json_type(state_json) = 'object'),
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  player_one_score INTEGER CHECK (player_one_score >= 0),
  player_two_score INTEGER CHECK (player_two_score >= 0),
  winner_slot INTEGER CHECK (winner_slot IN (0, 1)),
  winner_id TEXT,
  player_one_longest_pot_chain INTEGER CHECK (player_one_longest_pot_chain >= 0),
  player_two_longest_pot_chain INTEGER CHECK (player_two_longest_pot_chain >= 0),
  player_one_highest_break INTEGER CHECK (player_one_highest_break >= 0),
  player_two_highest_break INTEGER CHECK (player_two_highest_break >= 0),
  completed_at INTEGER CHECK (completed_at >= 0),
  CHECK (player_one_id <> player_two_id),
  CHECK (creator_id = player_one_id OR creator_id = player_two_id),
  CHECK (
    (
      status = 'active'
      AND player_one_score IS NULL
      AND player_two_score IS NULL
      AND winner_slot IS NULL
      AND winner_id IS NULL
      AND player_one_longest_pot_chain IS NULL
      AND player_two_longest_pot_chain IS NULL
      AND player_one_highest_break IS NULL
      AND player_two_highest_break IS NULL
      AND completed_at IS NULL
      AND json_extract(state_json, '$.isOver') IS 0
    )
    OR
    (
      status = 'completed'
      AND typeof(player_one_score) = 'integer'
      AND typeof(player_two_score) = 'integer'
      AND typeof(winner_slot) = 'integer'
      AND typeof(winner_id) = 'text'
      AND typeof(player_one_longest_pot_chain) = 'integer'
      AND typeof(player_two_longest_pot_chain) = 'integer'
      AND typeof(player_one_highest_break) = 'integer'
      AND typeof(player_two_highest_break) = 'integer'
      AND typeof(completed_at) = 'integer'
      AND winner_id = CASE winner_slot WHEN 0 THEN player_one_id ELSE player_two_id END
      AND CASE winner_slot
        WHEN 0 THEN player_one_score > player_two_score
        ELSE player_two_score > player_one_score
      END
      AND json_extract(state_json, '$.isOver') IS 1
      AND json_extract(state_json, '$.winner') IS winner_slot
      AND json_extract(state_json, '$.scores[0]') IS player_one_score
      AND json_extract(state_json, '$.scores[1]') IS player_two_score
    )
  ),
  FOREIGN KEY (creator_id) REFERENCES users (id) ON DELETE RESTRICT,
  FOREIGN KEY (player_one_id) REFERENCES users (id) ON DELETE RESTRICT,
  FOREIGN KEY (player_two_id) REFERENCES users (id) ON DELETE RESTRICT,
  FOREIGN KEY (winner_id) REFERENCES users (id) ON DELETE RESTRICT
);

WITH event_rows AS (
  SELECT
    game.game_id,
    CAST(event.key AS INTEGER) AS sequence_number,
    json_extract(event.value, '$.type') AS event_type,
    json_extract(event.value, '$.player') AS player,
    json_extract(event.value, '$.points') AS points,
    SUM(CASE WHEN json_extract(event.value, '$.type') = 'POT' THEN 0 ELSE 1 END)
      OVER (
        PARTITION BY game.game_id
        ORDER BY CAST(event.key AS INTEGER)
        ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
      ) AS break_number
  FROM tracked_games_before_results AS game, json_each(game.events_json) AS event
),
breaks AS (
  SELECT game_id, player, break_number, COUNT(*) AS pot_chain, SUM(points) AS break_score
  FROM event_rows
  WHERE event_type = 'POT'
  GROUP BY game_id, player, break_number
),
break_stats AS (
  SELECT
    game_id,
    MAX(CASE WHEN player = 0 THEN pot_chain ELSE 0 END) AS player_one_longest_pot_chain,
    MAX(CASE WHEN player = 1 THEN pot_chain ELSE 0 END) AS player_two_longest_pot_chain,
    MAX(CASE WHEN player = 0 THEN break_score ELSE 0 END) AS player_one_highest_break,
    MAX(CASE WHEN player = 1 THEN break_score ELSE 0 END) AS player_two_highest_break
  FROM breaks
  GROUP BY game_id
)
INSERT INTO tracked_games (
  game_id, creator_id, player_one_id, player_one_username, player_two_id,
  player_two_username, events_json, state_json, revision, status, created_at, updated_at,
  player_one_score, player_two_score, winner_slot, winner_id,
  player_one_longest_pot_chain, player_two_longest_pot_chain,
  player_one_highest_break, player_two_highest_break, completed_at
)
SELECT
  game.game_id, game.creator_id, game.player_one_id, game.player_one_username,
  game.player_two_id, game.player_two_username, game.events_json, game.state_json,
  game.revision, game.status, game.created_at, game.updated_at,
  CASE WHEN game.status = 'completed' THEN json_extract(game.state_json, '$.scores[0]') END,
  CASE WHEN game.status = 'completed' THEN json_extract(game.state_json, '$.scores[1]') END,
  CASE WHEN game.status = 'completed' THEN json_extract(game.state_json, '$.winner') END,
  CASE WHEN game.status = 'completed' THEN
    CASE json_extract(game.state_json, '$.winner')
      WHEN 0 THEN game.player_one_id
      ELSE game.player_two_id
    END
  END,
  CASE WHEN game.status = 'completed' THEN COALESCE(stats.player_one_longest_pot_chain, 0) END,
  CASE WHEN game.status = 'completed' THEN COALESCE(stats.player_two_longest_pot_chain, 0) END,
  CASE WHEN game.status = 'completed' THEN COALESCE(stats.player_one_highest_break, 0) END,
  CASE WHEN game.status = 'completed' THEN COALESCE(stats.player_two_highest_break, 0) END,
  CASE WHEN game.status = 'completed' THEN game.updated_at END
FROM tracked_games_before_results AS game
LEFT JOIN break_stats AS stats ON stats.game_id = game.game_id;

DROP TABLE tracked_games_before_results;

CREATE INDEX tracked_games_creator_idx ON tracked_games (creator_id, updated_at);
CREATE INDEX tracked_games_player_one_idx ON tracked_games (player_one_id, updated_at);
CREATE INDEX tracked_games_player_two_idx ON tracked_games (player_two_id, updated_at);
CREATE INDEX tracked_games_status_idx ON tracked_games (status, updated_at);
CREATE INDEX tracked_games_player_one_history_idx
  ON tracked_games (player_one_id, status, completed_at DESC);
CREATE INDEX tracked_games_player_two_history_idx
  ON tracked_games (player_two_id, status, completed_at DESC);
CREATE INDEX tracked_games_head_to_head_idx
  ON tracked_games (player_one_id, player_two_id, status, completed_at DESC);
CREATE INDEX tracked_games_head_to_head_reverse_idx
  ON tracked_games (player_two_id, player_one_id, status, completed_at DESC);
CREATE INDEX tracked_games_winner_idx ON tracked_games (winner_id, completed_at DESC);
