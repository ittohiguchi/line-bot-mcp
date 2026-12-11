import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';

export async function readSecret(name,label=name) {
  if (process.env[name]) return process.env[name];
  if (!process.stdin.isTTY) throw new Error(`${name} is required (use an interactive terminal or environment variable).`);
  const sink = new Writable({write(_chunk,_encoding,done){done();}});
  const rl = createInterface({input:process.stdin,output:sink,terminal:true});
  process.stdout.write(`${label}（入力は非表示）: `);
  try { return (await rl.question('')).trim(); }
  finally { rl.close();process.stdout.write('\n'); }
}
export function workerUrl(value) {
  if (!value) throw new Error('Worker URL is required, e.g. https://line-bot-mcp.example.workers.dev');
  const url = new URL(value);
  if (url.protocol!=='https:' && !['localhost','127.0.0.1'].includes(url.hostname)) throw new Error('HTTPS is required.');
  if (url.username || url.password || url.search || url.hash || !['','/','/mcp'].includes(url.pathname)) throw new Error('Use the Worker origin URL, without credentials/query/path.');
  return url.origin;
}
export async function confirmation(prompt) {
  if (!process.stdin.isTTY) throw new Error('Run this command interactively.');
  const rl = createInterface({input:process.stdin,output:process.stdout});
  try { return (await rl.question(prompt)).trim()==='yes'; }
  finally { rl.close(); }
}
