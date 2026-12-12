export interface Env {
  DB: D1Database;
  MEDIA: R2Bucket;
  LINE_CHANNEL_SECRET: string;
  LINE_CHANNEL_ACCESS_TOKEN: string;
  MCP_AUTH_TOKEN: string;
  MCP_ADMIN_TOKEN?: string;
  MCP_AUTH_HEADER?: string;
  SEND_POLICY?: string;
  ALLOWED_CONVERSATIONS?: string;
  ALLOWED_ORIGINS?: string;
  MAX_MEDIA_BYTES?: string;
  HISTORY_RETENTION_DAYS?: string;
  MEDIA_RETENTION_DAYS?: string;
  MAX_DATABASE_BYTES?: string;
  MAX_STORAGE_MEDIA_BYTES?: string;
}

export interface OutboxRow {
  id: string;
  conversation_id: string;
  text: string;
  payload_hash: string;
  retry_key: string;
  status: string;
  approved_at: number | null;
  first_attempt_at: number | null;
  attempts: number;
  next_attempt_at: number;
  lease_until: number;
  request_id: string | null;
  error_code: string | null;
  created_at: number;
  updated_at: number;
}

export interface MediaRow {
  message_id: string;
  conversation_id: string;
  object_key: string;
  status: string;
  attempts: number;
  content_type: string | null;
  byte_length: number | null;
  reserved_bytes: number;
  created_at: number;
  lease_until: number;
}
