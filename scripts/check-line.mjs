import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const root=fileURLToPath(new URL('../',import.meta.url));
const base='https://test-worker.example';
const token='fake-line-token-for-configure-check';
const marker='MOCK_REQUESTS=';

function configure(scenario={},apply=false) {
  const preload=`
    import assert from 'node:assert/strict';
    const scenario=${JSON.stringify(scenario)};
    const calls=[];
    globalThis.fetch=async (url,init={})=>{
      const request=new Request(url,init);
      assert.equal(request.redirect,'error');
      calls.push({method:request.method,url:request.url,...(init.body?{body:JSON.parse(init.body)}:{})});
      if (request.url==='${base}/health') {
        return Response.json({service:scenario.wrongWorker?'another-service':'line-bot-mcp'});
      }
      assert.equal(new URL(request.url).origin,'https://api.line.me');
      assert.equal(request.headers.get('Authorization'),'Bearer ${token}');
      const error=status=>Response.json({message:'Webhook endpoint not found'},{status});
      const path=new URL(request.url).pathname;
      if (path==='/v2/bot/info' && request.method==='GET') {
        if (scenario.infoStatus) return error(scenario.infoStatus);
        return Response.json({displayName:'Test Bot',basicId:'@test'});
      }
      if (path==='/v2/bot/channel/webhook/endpoint' && request.method==='GET') {
        if (scenario.current) return Response.json({endpoint:scenario.current,active:true});
        return error(scenario.endpointStatus??404);
      }
      if (path==='/v2/bot/channel/webhook/endpoint' && request.method==='PUT') {
        if (scenario.putStatus) return error(scenario.putStatus);
        assert.deepEqual(JSON.parse(init.body),{endpoint:'${base}/webhook'});
        return Response.json({});
      }
      if (path==='/v2/bot/channel/webhook/test' && request.method==='POST') {
        assert.deepEqual(JSON.parse(init.body),{endpoint:'${base}/webhook'});
        return Response.json({success:true});
      }
      throw new Error('Unexpected request');
    };
    process.on('exit',()=>console.log('${marker}'+JSON.stringify(calls)));
  `;
  const child=spawnSync(process.execPath,[
    '--import','data:text/javascript;base64,'+Buffer.from(preload).toString('base64'),
    'scripts/configure-line.mjs',base,...(apply?['--apply']:[]),
  ],{cwd:root,encoding:'utf8',timeout:10000,env:{LINE_CHANNEL_ACCESS_TOKEN:token}});
  assert.ifError(child.error);
  const output=child.stdout+child.stderr;
  assert(!output.includes(token),'The CLI must keep its token out of output.');
  const recorded=child.stdout.split('\n').find(line=>line.startsWith(marker));
  assert(recorded,'The local fetch fixture must record every request.');
  return {status:child.status,output,calls:JSON.parse(recorded.slice(marker.length))};
}

test('a new bot with no webhook can be previewed without writes',()=>{
  const result=configure();
  assert.equal(result.status,0,result.output);
  assert.match(result.output,/"currentWebhook": null/);
  assert.match(result.output,/"active": false/);
  assert.equal(result.calls.length,2);
  assert(result.calls.every(call=>call.method==='GET'));
});

test('initial webhook setup checks the Worker, sets the URL, then verifies it',()=>{
  const result=configure({},true);
  assert.equal(result.status,0,result.output);
  assert.deepEqual(result.calls.slice(2).map(call=>[call.method,call.url]),[
    ['GET',base+'/health'],
    ['PUT','https://api.line.me/v2/bot/channel/webhook/endpoint'],
    ['POST','https://api.line.me/v2/bot/channel/webhook/test'],
  ]);
});

test('an existing webhook retains its endpoint and enabled state in the preview',()=>{
  const result=configure({current:'https://previous.example/webhook'});
  assert.equal(result.status,0,result.output);
  assert.match(result.output,/"currentWebhook": "https:\/\/previous.example\/webhook"/);
  assert.match(result.output,/"active": true/);
});

test('other LINE errors still stop configuration',()=>{
  for (const scenario of [{infoStatus:404},{infoStatus:401},{endpointStatus:403},{putStatus:404}]) {
    const result=configure(scenario,true);
    assert.equal(result.status,1,result.output);
    assert.match(result.output,/LINE API HTTP (401|403|404)/);
    assert(!result.calls.some(call=>call.url.endsWith('/webhook/test')));
    if (!scenario.putStatus) assert(result.calls.every(call=>call.method==='GET'));
  }
});

test('initial setup stops before writing when the Worker health identity differs',()=>{
  const result=configure({wrongWorker:true},true);
  assert.equal(result.status,1,result.output);
  assert.match(result.output,/Unexpected Worker endpoint/);
  assert(result.calls.every(call=>call.method==='GET'));
});
