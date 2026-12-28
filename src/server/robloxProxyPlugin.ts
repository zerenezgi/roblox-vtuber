import type { Plugin } from 'vite';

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
  next: () => void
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
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ usernames: [username], excludeBannedUsers: false }),
      });

      if (!upstream.ok) {
        sendJson(res, upstream.status, {
          error: `Roblox Users API returned ${upstream.status}.`,
        });
        return;
      }

      const json = (await upstream.json()) as {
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

      const upstream = await fetch(
        `https://thumbnails.roblox.com/v1/users/avatar-3d?userId=${userId}`
      );
      const body = await upstream.text();
      res.statusCode = upstream.status;
      res.setHeader(
        'Content-Type',
        upstream.headers.get('content-type') ?? 'application/json; charset=utf-8'
      );
      res.end(body);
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
        `https://avatar.roblox.com/v1/users/${userId}/avatar`
      );
      if (!upstream.ok) {
        sendJson(res, upstream.status, {
          error: `Roblox Avatar API returned ${upstream.status}.`,
        });
        return;
      }

      const data = (await upstream.json()) as {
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

      const upstream = await fetch(targetUrl.toString());
      if (!upstream.ok) {
        sendJson(res, upstream.status, {
          error: `Failed to fetch 3D manifest (${upstream.status}).`,
        });
        return;
      }

      const body = await upstream.text();
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=300');
      res.end(body);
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
      const upstream = await fetch(cdnUrl);
      if (!upstream.ok) {
        sendJson(res, upstream.status, {
          error: `Failed to fetch CDN asset (${upstream.status}).`,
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
    sendJson(res, 502, { error: message });
  }
}

export function robloxProxyPlugin(): Plugin {
  return {
    name: 'roblox-proxy-plugin',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url?.startsWith('/api/roblox/')) {
          void handleProxyRequest(req as HttpReq, res as HttpRes, next);
        } else {
          next();
        }
      });
    },
    configurePreviewServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url?.startsWith('/api/roblox/')) {
          void handleProxyRequest(req as HttpReq, res as HttpRes, next);
        } else {
          next();
        }
      });
    },
  };
}
