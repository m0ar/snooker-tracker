-- Application-level authentication throttling for every Pages hostname.
-- Keys are SHA-256 digests; attempted usernames and client addresses are never stored raw.
CREATE TABLE auth_rate_limits (
  scope TEXT NOT NULL CHECK (scope IN ('register_ip', 'login_ip', 'login_account')),
  key_hash TEXT NOT NULL CHECK (length(key_hash) = 64),
  attempts INTEGER NOT NULL CHECK (attempts BETWEEN 1 AND 31),
  window_started_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > window_started_at),
  PRIMARY KEY (scope, key_hash)
);

CREATE INDEX auth_rate_limits_expires_at_idx ON auth_rate_limits (expires_at);
