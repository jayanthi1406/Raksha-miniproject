CREATE TABLE users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 2 AND 100),
  email TEXT NOT NULL COLLATE NOCASE UNIQUE CHECK (length(email) <= 254),
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE emergency_contacts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 100),
  phone TEXT NOT NULL CHECK (length(phone) BETWEEN 7 AND 20),
  relationship TEXT NOT NULL DEFAULT 'Guardian' CHECK (length(relationship) BETWEEN 1 AND 60),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE alert_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  parent_alert_id INTEGER REFERENCES alert_history(id) ON DELETE CASCADE,
  alert_type TEXT NOT NULL CHECK (alert_type IN ('SOS', 'TEST_ALERT')),
  status TEXT NOT NULL CHECK (status IN ('COUNTDOWN_STARTED', 'PREPARED', 'CANCELLED')),
  message TEXT NOT NULL DEFAULT '' CHECK (length(message) <= 240),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE fraud_scan_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  input_type TEXT NOT NULL CHECK (input_type IN ('SMS', 'URL', 'CALLER')),
  risk_level TEXT NOT NULL CHECK (risk_level IN ('SAFE', 'SUSPICIOUS', 'HIGH_RISK')),
  risk_score INTEGER NOT NULL CHECK (risk_score BETWEEN 0 AND 99),
  result_summary TEXT NOT NULL CHECK (length(result_summary) BETWEEN 1 AND 500),
  triggers_json TEXT NOT NULL DEFAULT '[]',
  explanation TEXT NOT NULL DEFAULT '',
  recommendation TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX idx_emergency_contacts_user ON emergency_contacts(user_id, id);
CREATE INDEX idx_alert_history_user_created ON alert_history(user_id, created_at DESC);
CREATE INDEX idx_alert_history_parent ON alert_history(parent_alert_id);
CREATE INDEX idx_fraud_scan_user_created ON fraud_scan_history(user_id, created_at DESC);
