import type { Env } from './types';
import { AppError, authorized, json, originAllowed, sameSecret } from './security';
import { receiveWebhook } from './webhook';
import { processMedia, downloadMedia } from './media';
import { approveSend, getSend, processOutbox, sendStatus } from './sending';
import { handleMcp } from './mcp';
import { maintainStorage } from './storage';
import { downloadExport } from './export';

const worker = {
  async fetch(request: Request,env: Env,ctx: ExecutionContext): Promise<Response> {
    try {
      const path = new URL(request.url).pathname;
      if (path==='/health' && request.method==='GET') return json({ok:true,service:'line-bot-mcp'});
      if (path==='/webhook') {
        if (request.method!=='POST') return json({error:'method_not_allowed'},405);
        const response = await receiveWebhook(request,env);
        // Durable jobs have committed. Cron recovers interrupted background work.
        ctx.waitUntil(processMedia(env,1).catch(()=>console.error('media_background_failed')));
        return response;
      }
      if (path==='/mcp' || path==='/export' || path.startsWith('/media/') || path.startsWith('/admin/')) {
        if (!originAllowed(request,env)) return json({error:'invalid_origin'},403);
        const admin = path.startsWith('/admin/');
        if (admin && (!env.MCP_ADMIN_TOKEN || await sameSecret(env.MCP_ADMIN_TOKEN,env.MCP_AUTH_TOKEN ?? ''))) {
          return json({error:'separate_admin_token_required'},503);
        }
        if (!(await authorized(request,admin?env.MCP_ADMIN_TOKEN:env.MCP_AUTH_TOKEN,admin?'Authorization':env.MCP_AUTH_HEADER ?? 'Authorization'))) {
          const response = json({error:'unauthorized'},401);
          response.headers.set('WWW-Authenticate','Bearer realm="line-bot-mcp"');
          return response;
        }
        if (path==='/mcp') return await handleMcp(request,env);
        if (path==='/export' && request.method==='GET') return await downloadExport(request,env);
        const mediaMatch = path.match(/^\/media\/([a-zA-Z0-9_-]{1,128})$/);
        if (mediaMatch && request.method==='GET') return await downloadMedia(env,mediaMatch[1],request.headers.get('X-Line-Export')==='1');
        const approval = path.match(/^\/admin\/approvals\/([a-f0-9]{64})$/);
        if (approval && request.method==='GET') {
          const row = await getSend(env,approval[1]);
          return json({...sendStatus(row),text:row.text});
        }
        if (approval && request.method==='POST') return json(await approveSend(env,approval[1]));
      }
      return json({error:'not_found'},404);
    } catch (error) {
      if (error instanceof AppError) return json({error:error.code},error.status);
      console.error('request_failed'); // No request bodies, headers, secrets, or message text.
      return json({error:'internal_error'},500);
    }
  },
  async scheduled(event: ScheduledController,env: Env,ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil((async()=>{
      // Each kind of background work gets a separate invocation's CPU budget.
      const minute=new Date(event.scheduledTime).getUTCMinutes();
      if (minute===0) await maintainStorage(env);
      else if (minute%10===5) await processMedia(env,3,1);
      else await processOutbox(env,1);
    })());
  },
} satisfies ExportedHandler<Env>;
export default worker;
