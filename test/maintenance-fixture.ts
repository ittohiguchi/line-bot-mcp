// Synthetic dense cleanup workload, also used by the temporary live CPU benchmark.
export async function seedMaintenanceFixture(db:D1Database,count=200) {
  if(!Number.isInteger(count)||count<1||count>4000) throw new Error('Invalid fixture size.');
  const chat=`C${'f'.repeat(32)}`;
  await db.prepare('INSERT INTO conversations(id,type,active,first_seen_at,last_seen_at,state_at) VALUES (?,\'group\',1,1,1,1)').bind(chat).run();
  const series=`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<${count})`;
  await db.batch([
    db.prepare(`${series} INSERT INTO events(event_id,conversation_id,event_type,message_id,text,timestamp,received_at)
      SELECT 'event-'||x,?,'message','message-'||x,'old text',x,x FROM n`).bind(chat),
    db.prepare(`${series} INSERT INTO media(message_id,conversation_id,object_key,status,byte_length,reserved_bytes,created_at,updated_at)
      SELECT 'message-'||x,?,'line/object-'||x,'ready',1,1,x,x FROM n`).bind(chat),
    db.prepare(`${series} INSERT INTO outbox(id,conversation_id,text,payload_hash,retry_key,status,created_at,updated_at)
      SELECT 'outbox-'||x,?,'old sent text','hash-'||x,'retry-'||x,'accepted',x,x FROM n`).bind(chat),
    db.prepare(`${series} INSERT INTO unsent_messages(message_id,conversation_id,unsent_at)
      SELECT 'unsent-'||x,?,x FROM n`).bind(chat),
    db.prepare(`${series} INSERT INTO media(message_id,conversation_id,object_key,status,created_at,updated_at)
      SELECT 'deleted-'||x,?,'line/deleted-'||x,'deleted',x,x FROM n`).bind(chat),
  ]);
}
