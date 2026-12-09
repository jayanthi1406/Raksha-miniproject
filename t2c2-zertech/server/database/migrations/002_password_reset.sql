ALTER TABLE users
  ADD COLUMN IF NOT EXISTS auth_version INTEGER;

UPDATE users SET auth_version = 0 WHERE auth_version IS NULL;

ALTER TABLE users ALTER COLUMN auth_version SET DEFAULT 0;
ALTER TABLE users ALTER COLUMN auth_version SET NOT NULL;

CREATE TABLE IF NOT EXISTS password_reset_tokens (
  token_hash TEXT PRIMARY KEY CHECK (char_length(token_hash) = 64),
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  used_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_user
  ON password_reset_tokens(user_id, created_at DESC);
