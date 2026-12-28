import type { Plugin } from 'vite';

export interface RobloxProxyOptions {
  apiKey?: string;
}

interface HttpReq {
  method?: string;
  url?: string;
  on(event: 'data', listener: (chunk: Uint8Array) => void): void;
  on(event: 'end', listener: () => void): void;
  on(event: 'error', listener: (err: Error) => void): void;
}

interface HttpRes {
  statusCode: number;
  setHeader(name: string, value: string): void;
  end(body?: string | Uint8Array): void;
}

const HASH_PATTERN = /^[a-zA-Z0-9_-]+$/;
const NUMERIC_PATTERN = /^\d+$/;
const RBXCDN_HOST_PATTERN = /^t[0-7]\.rbxcdn\.com$/i;

const CLEAN_HEADERS: Record<string, string> = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'application/json',
};

function resolveRbxCdnUrl(hash: string): string {
  let i = 31;
  for (let t = 0; t < hash.length; t++) {
    i ^= hash.charCodeAt(t);
  }
  return `https://t${i % 8}.rbxcdn.com/${hash}`;
}

function sendJson(res: HttpRes, status: number, payload: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(payload));
}

function extractRobloxError(rawBody: string): string | null {
  const trimmed = rawBody.trim();
  if (!trimmed) return null;

  try {
    const parsed = JSON.parse(trimmed) as {
      errors?: Array<{ code?: number; message?: string }>;
      error?: string;
      message?: string;
    };
    const firstMsg = parsed.errors?.[0]?.message;
    if (firstMsg) return firstMsg;
    if (typeof parsed.error === 'string' && parsed.error.trim()) return parsed.error.trim();
    if (typeof parsed.message === 'string' && parsed.message.trim()) return parsed.message.trim();
  } catch {
    // Non-JSON response body
  }

  return trimmed.slice(0, 300);
}

function logUpstreamError(route: string, status: number, rawBody: string): void {
  const preview = rawBody.trim().slice(0, 500) || '(empty body)';
  console.error(`[roblox-proxy] ${route} -> HTTP ${status}: ${preview}`);
}

function readBody(req: HttpReq): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      resolve(new TextDecoder().decode(merged));
    });
    req.on('error', reject);
  });
}

async function handleProxyRequest(
  req: HttpReq,
  res: HttpRes,
  next: () => void,
  apiKey: string
): Promise<void> {
  const rawUrl = req.url ?? '';
  const url = new URL(rawUrl, 'http://localhost');
  const pathname = url.pathname;

  try {
    // POST /api/roblox/users
    if (pathname === '/api/roblox/users' && req.method === 'POST') {
      const rawBody = await readBody(req);
      let parsed: { username?: unknown };
      try {
        parsed = JSON.parse(rawBody || '{}');
      } catch {
        sendJson(res, 400, { error: 'Invalid JSON request body.' });
        return;
      }

      const username =
        typeof parsed.username === 'string' ? parsed.username.trim() : '';
      if (!username) {
        sendJson(res, 400, { error: 'Username is required.' });
        return;
      }

      const upstream = await fetch('https://users.roblox.com/v1/usernames/users', {
        method: 'POST',
        headers: { ...CLEAN_HEADERS, 'Content-Type': 'application/json' },
        body: JSON.stringify({ usernames: [username], excludeBannedUsers: false }),
      });

      const bodyText = await upstream.text();
      if (!upstream.ok) {
        logUpstreamError('/api/roblox/users', upstream.status, bodyText);
        const detail = extractRobloxError(bodyText);
        sendJson(res, upstream.status, {
          error: detail
            ? `Roblox Users API returned ${upstream.status}: ${detail}`
            : `Roblox Users API returned ${upstream.status}.`,
          upstreamStatus: upstream.status,
        });
        return;
      }

      const json = JSON.parse(bodyText) as {
        data?: Array<{ id: number; name: string; displayName: string }>;
      };
      const user = json.data?.[0];
      if (!user) {
        sendJson(res, 404, { error: `Roblox user "${username}" not found.` });
        return;
      }

      sendJson(res, 200, {
        id: user.id,
        name: user.name,
        displayName: user.displayName,
      });
      return;
    }

    // GET /api/roblox/avatar-3d?userId=<id>
    if (pathname === '/api/roblox/avatar-3d' && req.method === 'GET') {
      const userId = url.searchParams.get('userId') ?? '';
      if (!NUMERIC_PATTERN.test(userId)) {
        sendJson(res, 400, { error: 'Valid numeric userId is required.' });
        return;
      }

      const headers: Record<string, string> = { ...CLEAN_HEADERS };
      if (apiKey) {
        headers['x-api-key'] = apiKey;
      }

      const upstream = await fetch(
        `https://thumbnails.roblox.com/v1/users/avatar-3d?userId=${userId}`,
        { headers }
      );
      const rawBody = await upstream.text();

      if (!upstream.ok) {
        logUpstreamError('/api/roblox/avatar-3d', upstream.status, rawBody);
        const detail = extractRobloxError(rawBody) ?? 'Unauthorized';
        if ((upstream.status === 401 || upstream.status === 403) && !apiKey) {
          sendJson(res, upstream.status, {
            error: `Roblox 3D Thumbnail API returned ${upstream.status} (${detail}). Add ROBLOX_API_KEY (thumbnails:read) to .env and restart dev server.`,
            upstreamStatus: upstream.status,
          });
          return;
        }
        sendJson(res, upstream.status, {
          error: `Roblox 3D Thumbnail API returned ${upstream.status}: ${detail}`,
          upstreamStatus: upstream.status,
        });
        return;
      }

      res.statusCode = upstream.status;
      res.setHeader(
        'Content-Type',
        upstream.headers.get('content-type') ?? 'application/json; charset=utf-8'
      );
      res.end(rawBody);
      return;
    }

    // GET /api/roblox/avatar-meta?userId=<id>
    if (pathname === '/api/roblox/avatar-meta' && req.method === 'GET') {
      const userId = url.searchParams.get('userId') ?? '';
      if (!NUMERIC_PATTERN.test(userId)) {
        sendJson(res, 400, { error: 'Valid numeric userId is required.' });
        return;
      }

      const upstream = await fetch(
        `https://avatar.roblox.com/v1/users/${userId}/avatar`,
        { headers: { ...CLEAN_HEADERS } }
      );
      const rawBody = await upstream.text();
      if (!upstream.ok) {
        logUpstreamError('/api/roblox/avatar-meta', upstream.status, rawBody);
        const detail = extractRobloxError(rawBody);
        sendJson(res, upstream.status, {
          error: detail
            ? `Roblox Avatar API returned ${upstream.status}: ${detail}`
            : `Roblox Avatar API returned ${upstream.status}.`,
          upstreamStatus: upstream.status,
        });
        return;
      }

      const data = JSON.parse(rawBody) as {
        playerAvatarType?: string;
        bodyColors?: Record<string, number>;
        scales?: Record<string, number>;
      };

      sendJson(res, 200, {
        playerAvatarType: data.playerAvatarType ?? 'Unknown',
        bodyColors: data.bodyColors ?? {},
        scales: data.scales ?? {},
      });
      return;
    }

    // GET /api/roblox/manifest?url=<encodedImageUrl>
    if (pathname === '/api/roblox/manifest' && req.method === 'GET') {
      const targetUrlRaw = url.searchParams.get('url') ?? '';
      if (!targetUrlRaw) {
        sendJson(res, 400, { error: 'Manifest url parameter is required.' });
        return;
      }

      let targetUrl: URL;
      try {
        targetUrl = new URL(targetUrlRaw);
      } catch {
        sendJson(res, 400, { error: 'Invalid manifest URL.' });
        return;
      }

      if (
        targetUrl.protocol !== 'https:' ||
        (!RBXCDN_HOST_PATTERN.test(targetUrl.hostname) &&
          !targetUrl.hostname.toLowerCase().endsWith('.rbxcdn.com'))
      ) {
        sendJson(res, 403, { error: 'Manifest URL host is not allowed.' });
        return;
      }

      const upstream = await fetch(targetUrl.toString(), {
        headers: { ...CLEAN_HEADERS },
      });
      const rawBody = await upstream.text();
      if (!upstream.ok) {
        logUpstreamError('/api/roblox/manifest', upstream.status, rawBody);
        const detail = extractRobloxError(rawBody);
        sendJson(res, upstream.status, {
          error: detail
            ? `Failed to fetch 3D manifest (${upstream.status}): ${detail}`
            : `Failed to fetch 3D manifest (${upstream.status}).`,
          upstreamStatus: upstream.status,
        });
        return;
      }

      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=300');
      res.end(rawBody);
      return;
    }

    // GET /api/roblox/hash/:hash
    if (pathname.startsWith('/api/roblox/hash/') && req.method === 'GET') {
      const hash = decodeURIComponent(pathname.slice('/api/roblox/hash/'.length));
      if (!hash || !HASH_PATTERN.test(hash)) {
        sendJson(res, 400, { error: 'Invalid asset hash.' });
        return;
      }

      const cdnUrl = resolveRbxCdnUrl(hash);
      const upstream = await fetch(cdnUrl, {
        headers: { ...CLEAN_HEADERS, Accept: '*/*' },
      });
      if (!upstream.ok) {
        const rawBody = await upstream.text();
        logUpstreamError('/api/roblox/hash', upstream.status, rawBody);
        const detail = extractRobloxError(rawBody);
        sendJson(res, upstream.status, {
          error: detail
            ? `Failed to fetch CDN asset (${upstream.status}): ${detail}`
            : `Failed to fetch CDN asset (${upstream.status}).`,
          upstreamStatus: upstream.status,
        });
        return;
      }

      const bytes = new Uint8Array(await upstream.arrayBuffer());
      res.statusCode = 200;
      res.setHeader(
        'Content-Type',
        upstream.headers.get('content-type') ?? 'application/octet-stream'
      );
      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.end(bytes);
      return;
    }

    next();
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unexpected proxy error.';
    console.error(`[roblox-proxy] ${pathname} -> ERROR: ${message}`);
    sendJson(res, 502, { error: message });
  }
}

export function robloxProxyPlugin(options: RobloxProxyOptions = {}): Plugin {
  const apiKey = (options.apiKey ?? '').trim();

  return {
    name: 'roblox-proxy-plugin',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url?.startsWith('/api/roblox/')) {
          void handleProxyRequest(req as HttpReq, res as HttpRes, next, apiKey);
        } else {
          next();
        }
      });
    },
    configurePreviewServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url?.startsWith('/api/roblox/')) {
          void handleProxyRequest(req as HttpReq, res as HttpRes, next, apiKey);
        } else {
          next();
        }
      });
    },
  };
}
