PRAGMA foreign_keys = ON;

CREATE TABLE accounts (
  id TEXT PRIMARY KEY, email TEXT NOT NULL, name TEXT NOT NULL, created INTEGER NOT NULL
);
CREATE TABLE sessions (
  hash TEXT PRIMARY KEY, uid TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('web','android')), expires INTEGER NOT NULL
);
CREATE INDEX session_expiry ON sessions(expires);
CREATE TABLE pairing (
  id TEXT PRIMARY KEY, challenge TEXT NOT NULL, expires INTEGER NOT NULL,
  approved_by TEXT REFERENCES accounts(id) ON DELETE CASCADE
);
CREATE TABLE invites (
  hash TEXT PRIMARY KEY, patient TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  guardian_email TEXT NOT NULL, expires INTEGER NOT NULL
);
CREATE TABLE guardians (
  patient TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  guardian TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  linked_at INTEGER NOT NULL, PRIMARY KEY(patient, guardian), CHECK(patient <> guardian)
);
CREATE TABLE devices (
  uid TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  session_hash TEXT NOT NULL REFERENCES sessions(hash) ON DELETE CASCADE,
  token TEXT NOT NULL UNIQUE, updated INTEGER NOT NULL
);
CREATE TABLE schedules (
  id TEXT PRIMARY KEY, patient TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  spec TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, next_fill INTEGER NOT NULL,
  filled_through TEXT NOT NULL, replaces TEXT UNIQUE REFERENCES schedules(id) ON DELETE CASCADE
);
CREATE INDEX schedules_fill ON schedules(active, next_fill);
CREATE TABLE doses (
  id TEXT PRIMARY KEY, schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
  patient TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  due INTEGER NOT NULL, deadline INTEGER NOT NULL, snapshot TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','taken','skipped','cancelled')),
  version INTEGER NOT NULL DEFAULT 0, amount TEXT, reported INTEGER, received INTEGER,
  last_event TEXT
);
CREATE INDEX dose_timeline ON doses(patient, due);
CREATE INDEX dose_escalation ON doses(state, deadline);
CREATE TABLE dose_events (
  id TEXT PRIMARY KEY, dose_id TEXT NOT NULL REFERENCES doses(id) ON DELETE CASCADE,
  state TEXT NOT NULL, amount TEXT, reported INTEGER NOT NULL, received INTEGER NOT NULL
);
CREATE TRIGGER save_dose_event AFTER UPDATE OF last_event ON doses
WHEN NEW.last_event IS NOT NULL AND NEW.last_event IS NOT OLD.last_event
BEGIN
  INSERT INTO dose_events VALUES (NEW.last_event, NEW.id, NEW.state, NEW.amount, NEW.reported, NEW.received);
END;
CREATE TABLE alerts (
  id TEXT PRIMARY KEY, dose_id TEXT REFERENCES doses(id) ON DELETE CASCADE,
  guardian TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, created INTEGER NOT NULL,
  acknowledged INTEGER, followup INTEGER,
  delivery TEXT NOT NULL DEFAULT 'queued',
  next_attempt INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
  lease TEXT, UNIQUE(dose_id, guardian)
);
CREATE INDEX alert_delivery ON alerts(delivery, next_attempt);
CREATE INDEX alert_guardian ON alerts(guardian, created);
CREATE TABLE scheduler_health (id INTEGER PRIMARY KEY CHECK(id = 1), last_run INTEGER NOT NULL);
