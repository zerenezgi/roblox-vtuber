import {
  handleRobloxProxyRequest,
  type ProxyReq,
  type ProxyRes,
} from '../src/server/robloxProxyHandler';

export default async function handler(req: ProxyReq, res: ProxyRes): Promise<void> {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } })
    .process?.env;
  const apiKey = (env?.ROBLOX_API_KEY ?? '').trim();

  await handleRobloxProxyRequest(
    req,
    res,
    () => {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ error: 'Unknown Roblox proxy route.' }));
    },
    apiKey
  );
}
