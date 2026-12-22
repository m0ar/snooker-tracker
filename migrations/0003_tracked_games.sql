-- Authoritative, server-provenanced state for registered-player games.
PRAGMA foreign_keys = ON;

CREATE TABLE tracked_games (
  game_id TEXT PRIMARY KEY NOT NULL,
  creator_id TEXT NOT NULL,
  player_one_id TEXT NOT NULL,
  player_one_username TEXT NOT NULL CHECK (length(player_one_username) BETWEEN 3 AND 32),
  player_two_id TEXT NOT NULL,
  player_two_username TEXT NOT NULL CHECK (length(player_two_username) BETWEEN 3 AND 32),
  events_json TEXT NOT NULL,
  state_json TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (player_one_id <> player_two_id),
  CHECK (creator_id = player_one_id OR creator_id = player_two_id),
  FOREIGN KEY (creator_id) REFERENCES users (id) ON DELETE RESTRICT,
  FOREIGN KEY (player_one_id) REFERENCES users (id) ON DELETE RESTRICT,
  FOREIGN KEY (player_two_id) REFERENCES users (id) ON DELETE RESTRICT
);

CREATE INDEX tracked_games_creator_idx ON tracked_games (creator_id, updated_at);
CREATE INDEX tracked_games_player_one_idx ON tracked_games (player_one_id, updated_at);
CREATE INDEX tracked_games_player_two_idx ON tracked_games (player_two_id, updated_at);
CREATE INDEX tracked_games_status_idx ON tracked_games (status, updated_at);
