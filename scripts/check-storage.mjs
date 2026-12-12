import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { mkdtemp,rm,writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root=fileURLToPath(new URL('../',import.meta.url));
const retained={id:'Default Multipart Abort Rule',enabled:true,conditions:{},
  abortMultipartUploadsTransition:{condition:{type:'Age',maxAge:604800}}};
const other={id:'another-prefix',enabled:true,conditions:{prefix:'other/'},
  deleteObjectsTransition:{condition:{type:'Age',maxAge:86400}}};
const oldRule={id:'line-bot-mcp-media-retention',enabled:true,conditions:{prefix:'line/'},
  deleteObjectsTransition:{condition:{type:'Age',maxAge:86400}}};

async function exercise(days,failGet=false) {
  const directory=await mkdtemp(join(tmpdir(),'line-storage-check-'));
  const configPath=join(directory,'project.json');
  await writeFile(configPath,JSON.stringify({accountId:'11111111111111111111111111111111',mediaRetentionDays:days}));
  const requests=[];
  const server=createServer(async(req,res)=>{
    const chunks=[];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({method:req.method,url:req.url,body:chunks.length?JSON.parse(Buffer.concat(chunks).toString()):null});
    const failure=failGet&&req.method==='GET';
    res.writeHead(failure?403:200,{'Content-Type':'application/json'});
    res.end(JSON.stringify(failure?{success:false,errors:[{code:10000,message:'Denied'}]}:
      {success:true,result:req.method==='GET'?{rules:[retained,other,oldRule]}:{}}));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  try {
    const child=spawn(process.execPath,['--input-type=module','-e',
      `import {cfJson,runCf} from './scripts/cf.mjs';
       import {project} from './project.config.ts';
       import {configureLifecycle} from './scripts/storage-lifecycle.mjs';
       configureLifecycle(cfJson,runCf,project.mediaBucketName,project.mediaRetentionDays);`],{
      cwd:root,stdio:['ignore','pipe','pipe'],env:{...process.env,LINE_BOT_CONFIG:configPath,
        CLOUDFLARE_API_TOKEN:'fake-token-for-local-test',
        CLOUDFLARE_API_BASE_URL:`http://127.0.0.1:${server.address().port}/client/v4`,DO_NOT_TRACK:'1'},
    });
    let output='';
    child.stdout.on('data',chunk=>{output+=chunk;});
    child.stderr.on('data',chunk=>{output+=chunk;});
    const [status]=await once(child,'close');
    return {requests,status,output};
  } finally {
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
    await rm(directory,{recursive:true,force:true});
  }
}
test('cf updates the bot lifecycle while preserving other and multipart rules',async()=>{
  const {requests,status,output}=await exercise('30');
  assert.equal(status,0,output);
  assert.deepEqual(requests.map(r=>r.method),['GET','PUT']);
  assert.deepEqual(requests[1].body,{rules:[{...retained,conditions:{prefix:''}},other,{...oldRule,
    deleteObjectsTransition:{condition:{type:'Age',maxAge:2592000}}}]});
});
test('disabling age expiry removes only the bot-owned rule',async()=>{
  const {requests,status,output}=await exercise('0');
  assert.equal(status,0,output);
  assert.deepEqual(requests[1].body,{rules:[{...retained,conditions:{prefix:''}},other]});
});
test('an unreadable lifecycle never results in overwriting bucket rules',async()=>{
  const {requests,status}=await exercise('30',true);
  assert.equal(status,1);
  assert.deepEqual(requests.map(r=>r.method),['GET']);
});
test('invalid retention settings fail before remote changes',async()=>{
  for (const days of ['-1','NaN','1.5','9007199254740992']) {
    const {requests,status}=await exercise(days);
    assert.equal(status,1);
    assert.equal(requests.length,0);
  }
});
