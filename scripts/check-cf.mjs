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
const fixture={
  accountId:'11111111111111111111111111111111',
  databaseId:'11111111-1111-4111-8111-111111111111',
  workerName:'test-line-worker',
};

// Exercise the real cf CLI against a local API, using only fake credentials.
const secrets={
  LINE_CHANNEL_SECRET:'fake-channel-secret-for-cli-check',
  LINE_CHANNEL_ACCESS_TOKEN:'fake-access-token-for-cli-check',
  MCP_AUTH_TOKEN:'fake-mcp-token-for-cli-check-at-least-32-characters',
};

async function exerciseUpload(fail) {
  const directory=await mkdtemp(join(tmpdir(),'line-cli-test-'));
  const configPath=join(directory,'project.json');
  await writeFile(configPath,JSON.stringify(fixture));
  const requests=[];
  const server=createServer(async(req,res)=>{
    const chunks=[];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({method:req.method,url:req.url,body:JSON.parse(Buffer.concat(chunks).toString())});
    res.writeHead(fail?400:200,{'Content-Type':'application/json'});
    res.end(JSON.stringify(fail
      ?{success:false,errors:[{code:1000,message:JSON.stringify(secrets)}]}
      :{success:true,result:Object.fromEntries(Object.keys(secrets).map(name=>[name,{name,type:'secret_text'}]))}));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  try {
    const child=spawn(process.execPath,['scripts/set-secrets.mjs'],{
      cwd:root,stdio:['ignore','pipe','pipe'],
      env:{...process.env,...secrets,
        LINE_BOT_CONFIG:configPath,
        CLOUDFLARE_API_TOKEN:'fake-cloudflare-token-only-for-local-test',
        CLOUDFLARE_API_BASE_URL:`http://127.0.0.1:${server.address().port}/client/v4`,
        DO_NOT_TRACK:'1',
      },
    });
    let output='';
    child.stdout.on('data',chunk=>{output+=chunk;});
    child.stderr.on('data',chunk=>{output+=chunk;});
    const [status]=await once(child,'close');
    assert.equal(requests.length,1);
    assert.equal(requests[0].method,'PATCH');
    assert.equal(requests[0].url,`/client/v4/accounts/${fixture.accountId}/workers/scripts/${fixture.workerName}/secrets-bulk`);
    assert.deepEqual(requests[0].body,{secrets:Object.fromEntries(Object.entries(secrets).map(([name,text])=>[name,{name,text,type:'secret_text'}]))});
    for (const value of Object.values(secrets)) assert(!output.includes(value),'Secret must not appear in CLI output.');
    return {status,output};
  } finally {
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
    await rm(directory,{recursive:true,force:true});
  }
}

test('cf uploads all secrets atomically through stdin without printing them',{timeout:20000},async()=>{
  const {status,output}=await exerciseUpload(false);
  assert.equal(status,0,output);
  assert.match(output,/Workers Secretsへ登録しました/);
});

test('cf errors cannot echo secret input to the user',{timeout:20000},async()=>{
  const {status,output}=await exerciseUpload(true);
  assert.equal(status,1);
  assert.match(output,/failed/);
});

test('an unconfigured clone stops remote operations before contacting Cloudflare',{timeout:20000},async()=>{
  const directory=await mkdtemp(join(tmpdir(),'line-config-test-'));
  const configPath=join(directory,'project.json');
  await writeFile(configPath,'{}');
  let requests=0;
  const server=createServer((_req,res)=>{requests++;res.writeHead(500);res.end();});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  try {
    for (const args of [
      ['scripts/deploy.mjs'],
      ['scripts/migrate-db.mjs','--remote'],
      ['scripts/setup-cloudflare.mjs'],
      ['scripts/set-secrets.mjs'],
      ['.agents/skills/setup-line-bot/scripts/initial-deploy.mjs','--apply'],
    ]) {
      const child=spawn(process.execPath,args,{
        cwd:root,stdio:['ignore','pipe','pipe'],
        env:{...process.env,...secrets,LINE_BOT_CONFIG:configPath,
          CLOUDFLARE_API_TOKEN:'fake-cloudflare-token-only-for-local-test',
          CLOUDFLARE_ACCOUNT_ID:fixture.accountId,
          CLOUDFLARE_API_BASE_URL:`http://127.0.0.1:${server.address().port}/client/v4`,
          DO_NOT_TRACK:'1',
        },
      });
      let output='';
      child.stdout.on('data',chunk=>{output+=chunk;});
      child.stderr.on('data',chunk=>{output+=chunk;});
      const [status]=await once(child,'close');
      assert.equal(status,1,`${args.join(' ')}: ${output}`);
      assert.match(output,/project\.local\.json/);
      for (const value of Object.values(secrets)) assert(!output.includes(value));
    }
    assert.equal(requests,0,'Remote commands must not fall back to a cached account.');
  } finally {
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
    await rm(directory,{recursive:true,force:true});
  }
});
