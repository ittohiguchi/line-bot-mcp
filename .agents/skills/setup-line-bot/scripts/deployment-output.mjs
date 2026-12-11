// Extract only public metadata. Never forward cf output containing secret input.
export function publicDeploymentInfo(result,worker) {
  const output=[result.stdout??'',result.stderr??''].join('\n').replace(/\u001b\[[0-9;]*m/g,'');
  const version=output.match(/Current Version ID:\s*([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\b/i)?.[1];
  let url;
  for (const match of output.matchAll(/https:\/\/[^\s"'<>]+/g)) {
    try {
      const candidate=new URL(match[0]);
      if (candidate.hostname.startsWith(worker+'.')&&candidate.hostname.endsWith('.workers.dev')
        &&!candidate.username&&!candidate.password&&!candidate.port
        &&candidate.pathname==='/'&&!candidate.search&&!candidate.hash) {
        url=candidate.origin;break;
      }
    } catch { /* Not a URL; leave it out. */ }
  }
  return {version,url};
}
