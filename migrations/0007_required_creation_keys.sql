-- Require canonical creation keys on every new tracked row while preserving historical null keys.
PRAGMA foreign_keys = ON;

-- Replace the 0006 guards: null remains valid only when an existing row is left untouched.
DROP TRIGGER IF EXISTS tracked_game_creation_key_insert_guard;
DROP TRIGGER IF EXISTS tracked_game_creation_key_update_guard;

CREATE TRIGGER tracked_game_creation_key_insert_guard
BEFORE INSERT ON tracked_games
BEGIN
  SELECT CASE WHEN
    NEW.creation_key IS NULL
    OR length(NEW.creation_key) <> 36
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
BEGIN
  SELECT CASE WHEN
    NEW.creation_key IS NULL
    OR length(NEW.creation_key) <> 36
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
