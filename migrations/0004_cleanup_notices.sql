ALTER TABLE storage_state ADD COLUMN export_hold_until INTEGER NOT NULL DEFAULT 0;

CREATE TABLE cleanup_plans (
  id TEXT PRIMARY KEY,
  resource TEXT NOT NULL CHECK(resource IN ('history','media')),
  reason TEXT NOT NULL CHECK(reason IN ('capacity','age')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','completed','cancelled')),
  created_at INTEGER NOT NULL,
  delete_after INTEGER NOT NULL,
  started_at INTEGER,
  completed_at INTEGER,
  urgent INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX cleanup_active ON cleanup_plans(resource) WHERE status='pending';
CREATE INDEX cleanup_recent ON cleanup_plans(status,created_at);
CREATE TABLE cleanup_items (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  plan_id TEXT NOT NULL REFERENCES cleanup_plans(id) ON DELETE CASCADE,
  item_key TEXT NOT NULL,
  event_seq INTEGER,
  message_id TEXT,
  conversation_id TEXT NOT NULL,
  timestamp INTEGER NOT NULL,
  byte_length INTEGER NOT NULL DEFAULT 0,
  processed_at INTEGER NOT NULL DEFAULT 0,
  UNIQUE(plan_id,item_key)
);
CREATE INDEX cleanup_pending ON cleanup_items(plan_id,processed_at,timestamp,seq);
CREATE INDEX cleanup_processed ON cleanup_items(processed_at,event_seq);
CREATE INDEX cleanup_message ON cleanup_items(message_id,plan_id);
CREATE TABLE cleanup_scopes (
  plan_id TEXT NOT NULL REFERENCES cleanup_plans(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL,
  count INTEGER NOT NULL,
  processed_count INTEGER NOT NULL DEFAULT 0,
  first_timestamp INTEGER NOT NULL,
  last_timestamp INTEGER NOT NULL,
  bytes INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(plan_id,conversation_id)
);
CREATE TRIGGER cleanup_progress AFTER UPDATE OF processed_at ON cleanup_items
WHEN OLD.processed_at=0 AND NEW.processed_at>0 BEGIN
  UPDATE cleanup_scopes SET processed_count=processed_count+1
    WHERE plan_id=NEW.plan_id AND conversation_id=NEW.conversation_id;
END;
ALTER TABLE media ADD COLUMN cleanup_plan_id TEXT REFERENCES cleanup_plans(id) ON DELETE SET NULL;
CREATE INDEX media_cleanup_plan ON media(cleanup_plan_id);
CREATE INDEX events_conversation_time ON events(conversation_id,timestamp,seq);
