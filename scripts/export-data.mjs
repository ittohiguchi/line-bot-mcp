import { mkdir,open,writeFile,rename } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { resolve,join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable,Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { readSecret,workerUrl } from './common.mjs';

export async function exportArchive(base,directory,{token,media=true,conversation,from,to,cleanupPlan,header='Authorization'}={}) {
  base=workerUrl(base);
  const destination=resolve(directory);
  await mkdir(destination,{mode:0o700});
  await mkdir(join(destination,'media'),{mode:0o700});
  const history=await open(join(destination,'events.jsonl'),'wx',0o600);
  const headers={[header]:header.toLowerCase()==='authorization'?`Bearer ${token}`:token};
  const client=new Client({name:'line-data-export',version:'1.0.0'});
  const manifest={format:'line-bot-mcp-jsonl-v1',origin:base,started_at:new Date().toISOString(),complete:false,
    events:0,unavailable_events:0,next_cursor:0,through_cursor:null,retention_version:null,media_included:media,attachments:[]};
  const seen=new Set();
  const persist=async()=>{
    await writeFile(join(destination,'manifest.json.tmp'),JSON.stringify(manifest,null,2)+'\n',{mode:0o600});
    await rename(join(destination,'manifest.json.tmp'),join(destination,'manifest.json'));
  };
  function privateUrl(value,kind) {
    const url=new URL(value);
    if (url.origin!==base||url.username||url.password||url.hash||
      (kind==='media'?!/^\/media\/[a-zA-Z0-9_-]{1,128}$/.test(url.pathname)||url.search:url.pathname!=='/export')) {
      throw new Error('Export returned an unexpected download URL.');
    }
    return url;
  }
  try {
    await persist();
    await client.connect(new StreamableHTTPClientTransport(new URL(base+'/mcp'),{requestInit:{headers,redirect:'manual'}}));
    const selection={...(conversation?{conversation_id:conversation}:{}),...(from?{from}:{}),...(to?{to}:{}),...(cleanupPlan?{cleanup_plan_id:cleanupPlan}:{})};
    const response=await client.callTool({name:'line_export_data',arguments:{limit:100,...selection}});
    if (response.isError) throw new Error('MCP export could not start.');
    let metadata=response.structuredContent;
    let text=response.content.find(item=>item.type==='resource'&&'text' in item.resource)?.resource.text;
    if (!metadata||typeof text!=='string') throw new Error('MCP export returned an invalid page.');
    manifest.through_cursor=metadata.through_cursor;
    manifest.retention_version=metadata.retention_version;
    manifest.selection=metadata.selection??selection;
    for (;;) {
      if (!Number.isSafeInteger(metadata.next_cursor)||metadata.next_cursor<manifest.next_cursor||
        (metadata.has_more&&metadata.next_cursor<=manifest.next_cursor)||
        metadata.through_cursor!==manifest.through_cursor||metadata.retention_version!==manifest.retention_version) {
        throw new Error('Export cursor changed unexpectedly. Restart into a new directory.');
      }
      const records=text.split('\n').filter(Boolean).map(line=>JSON.parse(line));
      if (records.length!==metadata.count) throw new Error('Export page was incomplete.');
      await history.writeFile(text);
      manifest.events+=records.length;
      manifest.unavailable_events+=records.filter(row=>row.unavailable).length;
      for (const row of records) {
        if (!media||(!row.media_url&&!row.media_required)||seen.has(row.message_id)) continue;
        if (!/^[a-zA-Z0-9_-]{1,128}$/.test(row.message_id)) throw new Error('Invalid attachment identifier.');
        seen.add(row.message_id);
        if(!row.media_url) {manifest.attachments.push({message_id:row.message_id,status:'unavailable'});continue;}
        const url=privateUrl(row.media_url,'media');
        const file=await fetch(url,{headers:{...headers,'X-Line-Export':'1'},redirect:'manual',signal:AbortSignal.timeout(120_000)});
        if (file.status===404||file.status===409) {
          await file.body?.cancel();
          manifest.attachments.push({message_id:row.message_id,status:'unavailable'});
          continue;
        }
        if (!file.ok||!file.body) {await file.body?.cancel();throw new Error('Attachment download failed.');}
        let bytes=0;
        const path=`media/${row.message_id}`;
        await pipeline(Readable.fromWeb(file.body),new Transform({transform(chunk,_encoding,done){
          bytes+=chunk.length;
          done(bytes>20_971_520?new Error('Attachment exceeds the supported size.'):null,chunk);
        }}),createWriteStream(join(destination,path+'.part'),{flags:'wx',mode:0o600}));
        if (row.byte_length!==null&&bytes!==row.byte_length) throw new Error('Attachment download was incomplete.');
        await rename(join(destination,path+'.part'),join(destination,path));
        manifest.attachments.push({message_id:row.message_id,status:'saved',path,bytes,content_type:row.content_type});
      }
      manifest.next_cursor=metadata.next_cursor;
      await persist();
      if (!metadata.has_more) break;
      const url=privateUrl(metadata.next_download_url,'export');
      const page=await fetch(url,{headers,redirect:'manual',signal:AbortSignal.timeout(30_000)});
      if (!page.ok) {
        await page.body?.cancel();
        throw new Error(page.status===409?'History changed during export. Restart into a new directory.':'Export page download failed.');
      }
      const chunks=[];
      let bytes=0;
      for await(const chunk of page.body) {
        bytes+=chunk.length;
        if(bytes>4*1024*1024) throw new Error('Export page exceeded its size bound.');
        chunks.push(chunk);
      }
      text=Buffer.concat(chunks).toString('utf8');
      metadata={next_cursor:Number(page.headers.get('X-Export-Next-Cursor')),
        through_cursor:Number(page.headers.get('X-Export-Through-Cursor')),
        retention_version:Number(page.headers.get('X-Export-Retention-Version')),
        count:Number(page.headers.get('X-Export-Count')),has_more:page.headers.get('X-Export-Has-More')==='true'};
      url.searchParams.set('after_cursor',String(metadata.next_cursor));
      metadata.next_download_url=url.href;
    }
    manifest.complete=manifest.unavailable_events===0&&manifest.attachments.every(item=>item.status==='saved');
    manifest.finished_at=new Date().toISOString();
    await persist();
    return {directory:destination,events:manifest.events,files:manifest.attachments.filter(item=>item.status==='saved').length,
      unavailableFiles:manifest.attachments.filter(item=>item.status==='unavailable').length,unavailableEvents:manifest.unavailable_events,complete:manifest.complete};
  } catch(error) {
    manifest.error=error.message;
    await persist();
    throw error;
  } finally {await history.close();await client.close();}
}

if (process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try {
    const args=process.argv.slice(2);
    const options={media:true};const positional=[];
    const flags={'--conversation':'conversation','--from':'from','--to':'to','--cleanup-plan':'cleanupPlan'};
    for(let i=0;i<args.length;i++) {
      if(args[i]==='--no-media') options.media=false;
      else if(Object.hasOwn(flags,args[i])) {
        if(!args[i+1]||args[i+1].startsWith('--')) throw new Error('Missing export option value.');
        options[flags[args[i]]]=args[++i];
      } else if(args[i].startsWith('--')) throw new Error('Unknown export option.');
      else positional.push(args[i]);
    }
    if (positional.length!==2) throw new Error('Usage: npm run export -- WORKER_URL NEW_DIRECTORY [--conversation ID] [--from ISO_DATETIME] [--to ISO_DATETIME] [--cleanup-plan ID] [--no-media]');
    const result=await exportArchive(positional[0],positional[1],{...options,token:await readSecret('MCP_AUTH_TOKEN'),header:process.env.MCP_AUTH_HEADER??'Authorization'});
    console.log(JSON.stringify(result,null,2));
    if (!result.complete) process.exitCode=2;
  } catch(error) {console.error(error.message);process.exitCode=1;}
}
