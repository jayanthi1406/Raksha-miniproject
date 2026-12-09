CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 2 AND 100),
  email TEXT NOT NULL UNIQUE CHECK (char_length(email) <= 254 AND email = lower(email)),
  password_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS emergency_contacts (
  id BIGSERIAL PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 100),
  phone TEXT NOT NULL CHECK (char_length(phone) BETWEEN 7 AND 20),
  relationship TEXT NOT NULL DEFAULT 'Guardian' CHECK (char_length(relationship) BETWEEN 1 AND 60),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS alert_history (
  id BIGSERIAL PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  parent_alert_id BIGINT REFERENCES alert_history(id) ON DELETE CASCADE,
  alert_type TEXT NOT NULL CHECK (alert_type IN ('SOS', 'TEST_ALERT')),
  status TEXT NOT NULL CHECK (status IN ('COUNTDOWN_STARTED', 'PREPARED', 'CANCELLED')),
  message TEXT NOT NULL DEFAULT '' CHECK (char_length(message) <= 240),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS fraud_scan_history (
  id BIGSERIAL PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  input_type TEXT NOT NULL CHECK (input_type IN ('SMS', 'URL', 'CALLER')),
  risk_level TEXT NOT NULL CHECK (risk_level IN ('SAFE', 'SUSPICIOUS', 'HIGH_RISK')),
  risk_score INTEGER NOT NULL CHECK (risk_score BETWEEN 0 AND 99),
  result_summary TEXT NOT NULL CHECK (char_length(result_summary) BETWEEN 1 AND 500),
  triggers_json TEXT NOT NULL DEFAULT '[]',
  explanation TEXT NOT NULL DEFAULT '',
  recommendation TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_emergency_contacts_user ON emergency_contacts(user_id, id);
CREATE INDEX IF NOT EXISTS idx_alert_history_user_created ON alert_history(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_alert_history_parent ON alert_history(parent_alert_id);
CREATE INDEX IF NOT EXISTS idx_fraud_scan_user_created ON fraud_scan_history(user_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_alert_history_one_final_event
  ON alert_history(parent_alert_id) WHERE parent_alert_id IS NOT NULL AND status IN ('PREPARED', 'CANCELLED');
