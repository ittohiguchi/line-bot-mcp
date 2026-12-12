CREATE INDEX media_capacity ON media(created_at)
  WHERE reserved_bytes>0 AND status IN ('ready','failed','pending');
CREATE INDEX media_conversation_jobs ON media(conversation_id,status,next_attempt_at,lease_until);
CREATE INDEX outbox_conversation_jobs ON outbox(conversation_id,status,next_attempt_at,lease_until);
ALTER TABLE storage_state ADD COLUMN retention_version INTEGER NOT NULL DEFAULT 0;
