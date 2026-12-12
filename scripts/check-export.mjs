import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp,rm,readFile,stat,writeFile,mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { exportArchive } from './export-data.mjs';

const token='fake-export-token-for-local-tests';
async function exercise(options,check) {
  const temporary=await mkdtemp(join(tmpdir(),'line-export-test-'));
  const directory=join(temporary,'backup');
  let base;
  const seen=[];
  const server=createServer(async(req,res)=>{
    seen.push(req.url);
    assert.equal(req.headers.authorization,`Bearer ${token}`);
    const row=(seq)=>({seq,text:`日本語\n本文${seq}`,message_id:`image-${seq}`,content_type:'image/png',byte_length:5,
      unavailable:!!options.removed&&seq===1,media_required:!!options.removed&&seq===2,
      media_url:seq===1?(options.foreignUrl??`${base}/media/image-1`):(options.missing?`${base}/media/image-2`:null)});
    if(req.url==='/mcp') {
      const chunks=[];for await(const chunk of req) chunks.push(chunk);
      const message=JSON.parse(Buffer.concat(chunks).toString());
      if(message.method==='tools/call'&&options.selection) assert.deepEqual(message.params.arguments,{limit:100,...options.selection});
      if(message.method.startsWith('notifications/')) {res.writeHead(204);res.end();return;}
      const result=message.method==='initialize'
        ?{protocolVersion:message.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'export-fixture',version:'1'}}
        :{structuredContent:{count:1,next_cursor:1,through_cursor:2,retention_version:0,has_more:true,next_download_url:base+'/export?after_cursor=1&through_cursor=2&retention_version=0'},
          content:[{type:'resource',resource:{uri:'line-export://fixture',mimeType:'application/x-ndjson',text:JSON.stringify(row(1))+'\n'}}]};
      res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({jsonrpc:'2.0',id:message.id,result}));
    } else if(req.url.startsWith('/export?')) {
      if(options.pruned) {res.writeHead(409);res.end();return;}
      res.writeHead(200,{'Content-Type':'application/x-ndjson','X-Export-Next-Cursor':'2','X-Export-Through-Cursor':'2',
        'X-Export-Retention-Version':'0','X-Export-Has-More':'false','X-Export-Count':'1'});
      res.end(JSON.stringify(row(2))+'\n');
    } else if(req.url==='/media/image-1') {assert.equal(req.headers['x-line-export'],'1');res.writeHead(200,{'Content-Type':'image/png'});res.end('image');}
    else {res.writeHead(404);res.end();}
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  base=`http://127.0.0.1:${server.address().port}`;
  try {await check({base,directory,seen});}
  finally {server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await rm(temporary,{recursive:true,force:true});}
}
test('downloads paginated JSONL and binary attachments into a private local directory',async()=>{
  await exercise({},async({base,directory})=>{
    const result=await exportArchive(base,directory,{token});
    assert.deepEqual({events:result.events,files:result.files,complete:result.complete},{events:2,files:1,complete:true});
    const rows=(await readFile(join(directory,'events.jsonl'),'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(rows[0].text,'日本語\n本文1');
    assert.equal(await readFile(join(directory,'media/image-1'),'utf8'),'image');
    assert.equal((await stat(directory)).mode&0o777,0o700);
    assert.equal((await stat(join(directory,'events.jsonl'))).mode&0o777,0o600);
    assert(!(await readFile(join(directory,'manifest.json'),'utf8')).includes(token));
  });
});
test('records expired attachments explicitly instead of reporting a complete backup',async()=>{
  await exercise({missing:true},async({base,directory})=>{
    const result=await exportArchive(base,directory,{token});
    assert.equal(result.complete,false);assert.equal(result.unavailableFiles,1);
    const manifest=JSON.parse(await readFile(join(directory,'manifest.json'),'utf8'));
    assert.deepEqual(manifest.attachments[1],{message_id:'image-2',status:'unavailable'});
  });
});
test('keeps a partial manifest when concurrent retention invalidates the export',async()=>{
  await exercise({pruned:true},async({base,directory})=>{
    await assert.rejects(exportArchive(base,directory,{token}),/History changed/);
    const manifest=JSON.parse(await readFile(join(directory,'manifest.json'),'utf8'));
    assert.equal(manifest.complete,false);assert.equal(manifest.events,1);
  });
});
test('refuses attachment URLs on another origin before sending credentials',async()=>{
  await exercise({foreignUrl:'https://untrusted.invalid/media/image-1'},async({base,directory,seen})=>{
    await assert.rejects(exportArchive(base,directory,{token}),/unexpected download URL/);
    assert(seen.every(path=>path==='/mcp'));
  });
});
test('preserves an existing output directory and supports a history-only export',async()=>{
  await exercise({},async({base,directory,seen})=>{
    await mkdir(directory);await writeFile(join(directory,'keep'),'original');
    await assert.rejects(exportArchive(base,directory,{token}),/EEXIST/);
    assert.equal(await readFile(join(directory,'keep'),'utf8'),'original');
    const result=await exportArchive(base,directory+'-text',{token,media:false});
    assert.equal(result.events,2);assert.equal(result.files,0);assert.equal(result.complete,true);
    assert(seen.every(path=>!path.startsWith('/media/')));
  });
});
test('passes chat, period, and cleanup-plan selections through MCP',async()=>{
  const selection={conversation_id:'C'+'a'.repeat(32),from:'2026-03-01T00:00:00+09:00',to:'2026-04-01T00:00:00+09:00',cleanup_plan_id:'d9b532c3-c932-4cd6-a218-c12ab31d8fae'};
  await exercise({selection},async({base,directory})=>{
    const result=await exportArchive(base,directory,{token,conversation:selection.conversation_id,from:selection.from,to:selection.to,cleanupPlan:selection.cleanup_plan_id});
    assert.equal(result.complete,true);
    assert.deepEqual(JSON.parse(await readFile(join(directory,'manifest.json'),'utf8')).selection,selection);
  });
});
test('marks already removed planned events and attachments as incomplete',async()=>{
  await exercise({removed:true},async({base,directory})=>{
    const result=await exportArchive(base,directory,{token});
    assert.equal(result.complete,false);assert.equal(result.unavailableEvents,1);assert.equal(result.unavailableFiles,1);
  });
});
