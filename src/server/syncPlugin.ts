import type { Plugin } from 'vite';

interface HttpReq {
  method?: string;
  url?: string;
  on(event: 'data', listener: (chunk: Uint8Array) => void): void;
  on(event: 'end', listener: () => void): void;
  on(event: 'error', listener: (err: Error) => void): void;
  on(event: 'close', listener: () => void): void;
}

interface HttpRes {
  statusCode: number;
  writableEnded?: boolean;
  setHeader(name: string, value: string): void;
  flushHeaders?(): void;
  write(chunk: string): boolean;
  end(body?: string | Uint8Array): void;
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

function sendJson(res: HttpRes, status: number, payload: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}

function safeWrite(clients: Set<HttpRes>, chunk: string): void {
  for (const client of Array.from(clients)) {
    if (client.writableEnded) {
      clients.delete(client);
      continue;
    }
    try {
      client.write(chunk);
    } catch {
      clients.delete(client);
    }
  }
}

export function obsSyncPlugin(): Plugin {
  const overlayClients = new Set<HttpRes>();
  const controlClients = new Set<HttpRes>();
  let latestStateJson: string | null = null;
  let latestFrameJson: string | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  const ensureHeartbeat = (): void => {
    if (heartbeatTimer !== null) return;
    heartbeatTimer = setInterval(() => {
      if (overlayClients.size === 0 && controlClients.size === 0) {
        if (heartbeatTimer !== null) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = null;
        }
        return;
      }
      safeWrite(overlayClients, ': keepalive\n\n');
      safeWrite(controlClients, ': keepalive\n\n');
    }, 15000);
  };

  const stopHeartbeat = (): void => {
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  };

  const broadcastStatus = (): void => {
    const payload = JSON.stringify({ overlayCount: overlayClients.size });
    safeWrite(controlClients, `event: status\ndata: ${payload}\n\n`);
  };

  const attachMiddleware = (server: {
    middlewares: {
      use: (fn: (req: HttpReq, res: HttpRes, next: () => void) => void) => void;
    };
    httpServer?: { on(event: 'close', listener: () => void): void } | null;
  }): void => {
    server.httpServer?.on('close', stopHeartbeat);

    server.middlewares.use((req, res, next) => {
      const rawUrl = req.url ?? '';
      const url = new URL(rawUrl, 'http://localhost');
      const pathname = url.pathname;

      // Clean SPA rewrite so /overlay works in both dev and preview servers
      if (pathname === '/overlay' || pathname === '/overlay/') {
        req.url = '/index.html' + url.search;
        next();
        return;
      }

      if (!pathname.startsWith('/api/sync/')) {
        next();
        return;
      }

      if (pathname === '/api/sync/stream' && req.method === 'GET') {
        const role = url.searchParams.get('role') === 'control' ? 'control' : 'overlay';

        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.flushHeaders?.();
        res.write(': connected\n\n');

        ensureHeartbeat();

        if (role === 'overlay') {
          overlayClients.add(res);
          if (latestStateJson !== null) {
            try {
              res.write(`event: state\ndata: ${latestStateJson}\n\n`);
            } catch {
              overlayClients.delete(res);
              return;
            }
          }
          if (latestFrameJson !== null) {
            try {
              res.write(`event: frame\ndata: ${latestFrameJson}\n\n`);
            } catch {
              overlayClients.delete(res);
              return;
            }
          }
          broadcastStatus();

          req.on('close', () => {
            overlayClients.delete(res);
            broadcastStatus();
          });
        } else {
          controlClients.add(res);
          try {
            const statusPayload = JSON.stringify({
              overlayCount: overlayClients.size,
            });
            res.write(`event: status\ndata: ${statusPayload}\n\n`);
          } catch {
            controlClients.delete(res);
            return;
          }
          req.on('close', () => {
            controlClients.delete(res);
          });
        }
        return;
      }

      if (pathname === '/api/sync/state' && req.method === 'POST') {
        void readBody(req)
          .then((rawBody) => {
            const trimmed = rawBody.trim();
            if (!trimmed) {
              sendJson(res, 400, { error: 'Empty state payload.' });
              return;
            }
            // Normalize onto a single line so SSE framing is always valid
            try {
              const normalized = JSON.stringify(JSON.parse(trimmed));
              latestStateJson = normalized;
              safeWrite(overlayClients, `event: state\ndata: ${normalized}\n\n`);
              sendJson(res, 200, { ok: true, overlayCount: overlayClients.size });
            } catch {
              sendJson(res, 400, { error: 'Invalid JSON state payload.' });
            }
          })
          .catch(() => {
            sendJson(res, 500, { error: 'Failed to read state payload.' });
          });
        return;
      }

      if (pathname === '/api/sync/frame' && req.method === 'POST') {
        void readBody(req)
          .then((rawBody) => {
            const trimmed = rawBody.trim();
            if (!trimmed) {
              res.statusCode = 204;
              res.end();
              return;
            }
            try {
              const normalized = JSON.stringify(JSON.parse(trimmed));
              latestFrameJson = normalized;
              safeWrite(overlayClients, `event: frame\ndata: ${normalized}\n\n`);
              res.statusCode = 204;
              res.end();
            } catch {
              sendJson(res, 400, { error: 'Invalid JSON frame payload.' });
            }
          })
          .catch(() => {
            res.statusCode = 204;
            res.end();
          });
        return;
      }

      next();
    });
  };

  return {
    name: 'obs-sync-plugin',
    configureServer(server) {
      attachMiddleware(
        server as unknown as {
          middlewares: {
            use: (fn: (req: HttpReq, res: HttpRes, next: () => void) => void) => void;
          };
          httpServer?: { on(event: 'close', listener: () => void): void } | null;
        }
      );
    },
    configurePreviewServer(server) {
      attachMiddleware(
        server as unknown as {
          middlewares: {
            use: (fn: (req: HttpReq, res: HttpRes, next: () => void) => void) => void;
          };
          httpServer?: { on(event: 'close', listener: () => void): void } | null;
        }
      );
    },
  };
}
