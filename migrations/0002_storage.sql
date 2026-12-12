CREATE TABLE storage_state (
  id INTEGER PRIMARY KEY CHECK (id=1),
  media_bytes INTEGER NOT NULL DEFAULT 0 CHECK (media_bytes>=0),
  event_floor INTEGER NOT NULL DEFAULT 0,
  pruned_seq INTEGER NOT NULL DEFAULT 0,
  maintenance_at INTEGER NOT NULL DEFAULT 0
);
INSERT INTO storage_state (id) VALUES (1);
CREATE TRIGGER event_retention_guard BEFORE INSERT ON events
WHEN NEW.timestamp<=(SELECT event_floor FROM storage_state WHERE id=1) BEGIN
  SELECT RAISE(IGNORE);
END;

ALTER TABLE media ADD COLUMN reserved_bytes INTEGER NOT NULL DEFAULT 0;
-- Retain a conservative reservation for interrupted uploads from older versions.
UPDATE media SET reserved_bytes=CASE
  WHEN status='ready' THEN COALESCE(byte_length,20971520)
  WHEN status IN ('processing','deleting','failed') OR (status='pending' AND attempts>0) THEN 20971520
  ELSE 0 END;
UPDATE storage_state SET media_bytes=(SELECT COALESCE(SUM(reserved_bytes),0) FROM media);
CREATE TRIGGER media_reservation_insert AFTER INSERT ON media BEGIN
  UPDATE storage_state SET media_bytes=media_bytes+NEW.reserved_bytes WHERE id=1;
END;
CREATE TRIGGER media_reservation_update AFTER UPDATE OF reserved_bytes ON media BEGIN
  UPDATE storage_state SET media_bytes=media_bytes+NEW.reserved_bytes-OLD.reserved_bytes WHERE id=1;
END;
CREATE TRIGGER media_reservation_delete AFTER DELETE ON media BEGIN
  UPDATE storage_state SET media_bytes=media_bytes-OLD.reserved_bytes WHERE id=1;
END;

CREATE INDEX events_retention ON events(timestamp,seq);
CREATE INDEX media_retention ON media(created_at) WHERE status NOT IN ('deleted','deleting');
CREATE INDEX media_cleanup ON media(message_id) WHERE status='deleted' AND reserved_bytes=0;
CREATE INDEX unsent_retention ON unsent_messages(unsent_at);
CREATE INDEX outbox_retention ON outbox(updated_at) WHERE status IN ('accepted','failed','uncertain') AND text<>'';
