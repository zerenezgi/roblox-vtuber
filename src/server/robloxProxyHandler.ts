export interface ProxyReq {
  method?: string;
  url?: string;
  body?: unknown;
  on?(event: 'data', listener: (chunk: Uint8Array) => void): void;
  on?(event: 'end', listener: () => void): void;
  on?(event: 'error', listener: (err: Error) => void): void;
}

export interface ProxyRes {
  statusCode: number;
  setHeader(name: string, value: string): void;
  end(body?: string | Uint8Array): void;
}

const HASH_PATTERN = /^[a-zA-Z0-9_-]+$/;
const SAFE_PATH_PATTERN = /^[a-zA-Z0-9_./-]+$/;
const NUMERIC_PATTERN = /^\d+$/;
const RBXCDN_HOST_PATTERN = /^(?:t[0-7]|c[0-7]|tr)\.rbxcdn\.com$/i;
const VALID_STEPS = new Set(['obj', 'mtl', 'texture', 'manifest', 'asset']);

const CLEAN_HEADERS: Record<string, string> = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'application/json',
};

function computeShard(hash: string): number {
  let i = 31;
  for (let t = 0; t < hash.length; t++) {
    i ^= hash.charCodeAt(t);
  }
  return i % 8;
}

function isAllowedRbxCdnHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return RBXCDN_HOST_PATTERN.test(lower) || lower.endsWith('.rbxcdn.com');
}

function buildCdnCandidateUrls(
  rawRef: string
): { ok: true; urls: string[] } | { ok: false; error: string } {
  const ref = rawRef.trim();
  if (!ref) {
    return { ok: false, error: 'Asset reference is empty.' };
  }

  if (/^https?:\/\//i.test(ref)) {
    let parsed: URL;
    try {
      parsed = new URL(ref);
    } catch {
      return { ok: false, error: 'Invalid asset URL.' };
    }
    if (parsed.protocol === 'http:') {
      parsed.protocol = 'https:';
    }
    if (parsed.protocol !== 'https:' || !isAllowedRbxCdnHost(parsed.hostname)) {
      return { ok: false, error: 'Asset URL host is not allowed.' };
    }
    return { ok: true, urls: [parsed.toString()] };
  }

  if (ref.includes('/')) {
    if (ref.startsWith('/') || ref.includes('..') || !SAFE_PATH_PATTERN.test(ref)) {
      return { ok: false, error: 'Invalid asset path.' };
    }
    const shard = computeShard(ref);
    return {
      ok: true,
      urls: [
        `https://tr.rbxcdn.com/${ref}`,
        `https://t${shard}.rbxcdn.com/${ref}`,
        `https://c${shard}.rbxcdn.com/${ref}`,
      ],
    };
  }

  if (!HASH_PATTERN.test(ref)) {
    return { ok: false, error: 'Invalid asset hash.' };
  }

  const shard = computeShard(ref);
  return {
    ok: true,
    urls: [
      `https://t${shard}.rbxcdn.com/${ref}`,
      `https://tr.rbxcdn.com/${ref}`,
      `https://c${shard}.rbxcdn.com/${ref}`,
    ],
  };
}

function isXmlErrorBody(rawBody: string): boolean {
  const trimmed = rawBody.trim();
  return /^<\?xml/i.test(trimmed) || /<Error[\s>]/i.test(trimmed);
}

function extractXmlTag(rawBody: string, tag: string): string | null {
  const match = rawBody.match(new RegExp(`<${tag}>([^<]+)</${tag}>`, 'i'));
  return match?.[1]?.trim() || null;
}

function formatFriendlyCdnError(step: string, status: number, rawBody: string): string {
  const isAccessDenied =
    status === 403 ||
    (isXmlErrorBody(rawBody) &&
      (extractXmlTag(rawBody, 'Code') ?? '').toLowerCase() === 'accessdenied');

  if (isAccessDenied) {
    return step === 'manifest'
      ? "Roblox CDN blocked or expired this avatar's 3D manifest (403)."
      : "Roblox CDN blocked or expired this avatar's 3D files (403).";
  }

  if (status === 404) {
    return step === 'manifest'
      ? "Roblox CDN could not find this avatar's 3D manifest (404)."
      : "Roblox CDN could not find this avatar's 3D files (404).";
  }

  return `Failed to fetch ${step} from Roblox CDN (${status}).`;
}

function sendJson(res: ProxyRes, status: number, payload: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(payload));
}

function toBinaryPayload(bytes: Uint8Array): Uint8Array {
  const maybeBuffer = (
    globalThis as { Buffer?: { from(input: Uint8Array): Uint8Array } }
  ).Buffer;
  return maybeBuffer ? maybeBuffer.from(bytes) : bytes;
}

function extractRobloxError(rawBody: string): string | null {
  const trimmed = rawBody.trim();
  if (!trimmed) return null;

  if (isXmlErrorBody(trimmed)) {
    const code = extractXmlTag(trimmed, 'Code');
    const message = extractXmlTag(trimmed, 'Message');
    if (
      code &&
      message &&
      code.toLowerCase() !== message.toLowerCase().replace(/\s+/g, '')
    ) {
      return `${code}: ${message}`;
    }
    return code ?? message ?? 'CDN error';
  }

  try {
    const parsed = JSON.parse(trimmed) as {
      errors?: Array<{ code?: number; message?: string }>;
      error?: string;
      message?: string;
    };
    const firstMsg = parsed.errors?.[0]?.message;
    if (firstMsg) return firstMsg;
    if (typeof parsed.error === 'string' && parsed.error.trim()) {
      return parsed.error.trim();
    }
    if (typeof parsed.message === 'string' && parsed.message.trim()) {
      return parsed.message.trim();
    }
  } catch {
    // Non-JSON response body
  }

  return trimmed.slice(0, 200);
}

function logUpstreamError(route: string, status: number, rawBody: string): void {
  const detail = extractRobloxError(rawBody) ?? '(empty body)';
  console.error(`[roblox-proxy] ${route} -> HTTP ${status}: ${detail}`);
}

async function readJsonBody(req: ProxyReq): Promise<Record<string, unknown>> {
  let preParsed: unknown;
  try {
    preParsed = req.body;
  } catch (err) {
    throw new Error(
      `Failed to parse request body: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  if (preParsed !== undefined && preParsed !== null) {
    if (typeof preParsed === 'string') {
      return JSON.parse(preParsed || '{}') as Record<string, unknown>;
    }
    if (preParsed instanceof Uint8Array) {
      return JSON.parse(new TextDecoder().decode(preParsed) || '{}') as Record<
        string,
        unknown
      >;
    }
    if (typeof preParsed === 'object') {
      return preParsed as Record<string, unknown>;
    }
  }

  if (!req.on) return {};

  const rawText = await new Promise<string>((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    req.on!('data', (chunk) => chunks.push(chunk));
    req.on!('end', () => {
      const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      resolve(new TextDecoder().decode(merged));
    });
    req.on!('error', reject);
  });

  return JSON.parse(rawText || '{}') as Record<string, unknown>;
}

/**
 * Resolves the canonical `/api/roblox/...` pathname whether invoked from
 * Vite middleware (`/api/roblox/users`) or Vercel rewrite (`/api/roblox?__path=users`).
 */
function resolveCanonicalPathname(url: URL): string {
  const rewrittenPath = url.searchParams.get('__path');
  if (rewrittenPath !== null) {
    const clean = rewrittenPath.replace(/^\/+/, '');
    return `/api/roblox/${clean}`;
  }
  return url.pathname;
}

export async function handleRobloxProxyRequest(
  req: ProxyReq,
  res: ProxyRes,
  onUnhandled: () => void,
  apiKey: string
): Promise<void> {
  const rawUrl = req.url ?? '';
  const url = new URL(rawUrl, 'http://localhost');
  const pathname = resolveCanonicalPathname(url);
  const method = (req.method ?? 'GET').toUpperCase();

  try {
    // POST /api/roblox/users
    if (pathname === '/api/roblox/users' && method === 'POST') {
      let parsed: Record<string, unknown>;
      try {
        parsed = await readJsonBody(req);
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
    if (pathname === '/api/roblox/avatar-3d' && method === 'GET') {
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
            error: `Roblox 3D Thumbnail API returned ${upstream.status} (${detail}). Configure ROBLOX_API_KEY (thumbnails:read) in environment variables.`,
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
    if (pathname === '/api/roblox/avatar-meta' && method === 'GET') {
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

    // GET /api/roblox/avatar-headshot?userId=<id>[&format=json]
    if (pathname === '/api/roblox/avatar-headshot' && method === 'GET') {
      const userId = url.searchParams.get('userId') ?? '';
      if (!NUMERIC_PATTERN.test(userId)) {
        sendJson(res, 400, { error: 'Valid numeric userId is required.' });
        return;
      }

      const wantJson = url.searchParams.get('format') === 'json';
      const thumbApiUrl = `https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=${userId}&size=150x150&format=Png&isCircular=true`;

      let imageUrl = '';
      let state = '';
      let lastStatus = 502;
      let lastBody = '';

      for (let attempt = 0; attempt < 3; attempt++) {
        let thumbRes = await fetch(thumbApiUrl, { headers: { ...CLEAN_HEADERS } });
        if ((thumbRes.status === 401 || thumbRes.status === 403) && apiKey) {
          thumbRes = await fetch(thumbApiUrl, {
            headers: { ...CLEAN_HEADERS, 'x-api-key': apiKey },
          });
        }

        lastStatus = thumbRes.status;
        lastBody = await thumbRes.text();
        if (!thumbRes.ok) {
          logUpstreamError('/api/roblox/avatar-headshot', thumbRes.status, lastBody);
          sendJson(res, thumbRes.status, {
            error: `Roblox Headshot API returned ${thumbRes.status}.`,
          });
          return;
        }

        const parsed = JSON.parse(lastBody) as {
          data?: Array<{ state?: string; imageUrl?: string }>;
        };
        const entry = parsed.data?.[0];
        state = entry?.state ?? '';
        imageUrl = entry?.imageUrl ?? '';

        if (state === 'Completed' && imageUrl) break;
        if (state === 'Pending' && attempt < 2) {
          await new Promise((r) => setTimeout(r, 450));
          continue;
        }
        break;
      }

      if (!imageUrl) {
        sendJson(res, 404, {
          error: `Avatar headshot not available (state: ${state || 'empty'}).`,
          upstreamStatus: lastStatus,
        });
        return;
      }

      let targetUrl: URL;
      try {
        targetUrl = new URL(imageUrl);
      } catch {
        sendJson(res, 502, { error: 'Invalid headshot URL returned by Roblox.' });
        return;
      }

      if (targetUrl.protocol !== 'https:' || !isAllowedRbxCdnHost(targetUrl.hostname)) {
        sendJson(res, 403, { error: 'Headshot URL host is not allowed.' });
        return;
      }

      if (wantJson) {
        sendJson(res, 200, {
          userId: Number(userId),
          state,
          imageUrl: targetUrl.toString(),
        });
        return;
      }

      const imgRes = await fetch(targetUrl.toString(), {
        headers: { ...CLEAN_HEADERS, Accept: 'image/*' },
      });
      if (!imgRes.ok) {
        sendJson(res, imgRes.status, {
          error: 'Failed to download avatar headshot image.',
        });
        return;
      }

      const bytes = new Uint8Array(await imgRes.arrayBuffer());
      res.statusCode = 200;
      res.setHeader(
        'Content-Type',
        imgRes.headers.get('content-type') ?? 'image/png'
      );
      res.setHeader('Cache-Control', 'public, max-age=1800');
      res.end(toBinaryPayload(bytes));
      return;
    }

    // GET /api/roblox/manifest?url=<encodedImageUrl>
    if (pathname === '/api/roblox/manifest' && method === 'GET') {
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

      if (targetUrl.protocol !== 'https:' || !isAllowedRbxCdnHost(targetUrl.hostname)) {
        sendJson(res, 403, { error: 'Manifest URL host is not allowed.' });
        return;
      }

      const upstream = await fetch(targetUrl.toString(), {
        headers: { ...CLEAN_HEADERS },
      });
      const rawBody = await upstream.text();
      if (!upstream.ok) {
        console.error(
          `[roblox-proxy] [manifest] ${targetUrl.toString()} -> HTTP ${upstream.status}`
        );
        sendJson(res, upstream.status, {
          error: formatFriendlyCdnError('manifest', upstream.status, rawBody),
          step: 'manifest',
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

    // GET /api/roblox/hash/:hash?step=obj|mtl|texture
    if (pathname.startsWith('/api/roblox/hash/') && method === 'GET') {
      const rawRef = decodeURIComponent(pathname.slice('/api/roblox/hash/'.length));
      const stepParam = (url.searchParams.get('step') ?? 'asset').toLowerCase();
      const step = VALID_STEPS.has(stepParam) ? stepParam : 'asset';

      const resolved = buildCdnCandidateUrls(rawRef);
      if (!resolved.ok) {
        sendJson(res, 400, { error: resolved.error, step, ref: rawRef });
        return;
      }

      const attempts: Array<{ url: string; status: number; err?: string }> = [];
      let lastHttpStatus = 0;
      let lastBody = '';

      for (const cdnUrl of resolved.urls) {
        let upstream: Response;
        try {
          upstream = await fetch(cdnUrl, {
            headers: { ...CLEAN_HEADERS, Accept: '*/*' },
          });
        } catch (err) {
          const cause = (err as { cause?: { code?: string } })?.cause;
          const errCode =
            cause?.code ?? (err instanceof Error ? err.message : 'fetch_error');
          attempts.push({ url: cdnUrl, status: 0, err: errCode });
          continue;
        }

        if (upstream.ok) {
          const bytes = new Uint8Array(await upstream.arrayBuffer());
          res.statusCode = 200;
          res.setHeader(
            'Content-Type',
            upstream.headers.get('content-type') ?? 'application/octet-stream'
          );
          res.setHeader('Cache-Control', 'public, max-age=3600');
          res.end(toBinaryPayload(bytes));
          return;
        }

        const rawBody = await upstream.text();
        lastHttpStatus = upstream.status;
        lastBody = rawBody;
        attempts.push({ url: cdnUrl, status: upstream.status });

        if (upstream.status !== 403 && upstream.status !== 404) {
          break;
        }
      }

      const summary = attempts
        .map((a) => `${a.url} (${a.status > 0 ? a.status : a.err ?? 'error'})`)
        .join(' -> ');
      console.error(`[roblox-proxy] [${step}] ${rawRef} failed: ${summary}`);

      const responseStatus = lastHttpStatus || 502;
      sendJson(res, responseStatus, {
        error: formatFriendlyCdnError(step, responseStatus, lastBody),
        step,
        ref: rawRef,
        tried: attempts.map((a) => ({
          url: a.url,
          status: a.status,
          ...(a.err ? { err: a.err } : {}),
        })),
        ...(lastHttpStatus ? { upstreamStatus: lastHttpStatus } : {}),
      });
      return;
    }

    onUnhandled();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[roblox-proxy] ${pathname} -> ERROR: ${message}`);
    sendJson(res, 500, { error: message || 'Unexpected proxy error.' });
  }
}
