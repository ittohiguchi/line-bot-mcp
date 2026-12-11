CREATE TABLE conversations (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK (type IN ('user','group','room')),
  active INTEGER NOT NULL DEFAULT 1,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  state_at INTEGER NOT NULL
);
CREATE TABLE events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  direction TEXT NOT NULL DEFAULT 'in' CHECK (direction IN ('in','out')),
  event_type TEXT NOT NULL,
  message_id TEXT,
  sender_id TEXT,
  message_type TEXT,
  text TEXT,
  metadata TEXT NOT NULL DEFAULT '{}',
  timestamp INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  unsent INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX events_conversation_seq ON events(conversation_id, seq);
CREATE INDEX events_message_id ON events(message_id);
CREATE TABLE unsent_messages (
  message_id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  unsent_at INTEGER NOT NULL
);
CREATE TABLE media (
  message_id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  object_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending',
  content_type TEXT,
  byte_length INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER NOT NULL DEFAULT 0,
  error_code TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX media_jobs ON media(status, next_attempt_at, lease_until);
CREATE TABLE outbox (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  text TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  retry_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL,
  approved_at INTEGER,
  first_attempt_at INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER NOT NULL DEFAULT 0,
  request_id TEXT,
  error_code TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX outbox_jobs ON outbox(status, next_attempt_at, lease_until);
