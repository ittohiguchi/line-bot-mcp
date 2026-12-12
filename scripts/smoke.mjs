import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { readSecret,workerUrl } from './common.mjs';

const client=new Client({name:'line-mcp-smoke-check',version:'0.1.0'});
try {
  const base=workerUrl(process.argv[2]);
  const token=await readSecret('MCP_AUTH_TOKEN');
  const header=process.env.MCP_AUTH_HEADER || 'Authorization';
  const headers={[header]:header.toLowerCase()==='authorization'?`Bearer ${token}`:token};
  const health=await fetch(base+'/health',{signal:AbortSignal.timeout(10000)});
  if (!health.ok || (await health.json()).service!=='line-bot-mcp') throw new Error('Health check failed.');
  const unauthorized=await fetch(base+'/mcp',{method:'POST',body:'{}',signal:AbortSignal.timeout(10000)});
  if (unauthorized.status!==401) throw new Error('Unauthenticated MCP requests must be rejected.');
  await client.connect(new StreamableHTTPClientTransport(new URL(base+'/mcp'),{requestInit:{headers}}));
  const {tools}=await client.listTools();
  if (tools.length!==8) throw new Error('Unexpected tool list.');
  const listing=await client.callTool({name:'line_list_conversations',arguments:{limit:1}});
  if (listing.isError) throw new Error('Authenticated D1 read failed.');
  console.log(JSON.stringify({health:'ok',authentication:'ok',mcp:'ok',database:'ok',tools:tools.map(t=>t.name),sentMessages:0},null,2));
} catch(error) { console.error(error.message);process.exitCode=1; }
finally { await client.close(); }
