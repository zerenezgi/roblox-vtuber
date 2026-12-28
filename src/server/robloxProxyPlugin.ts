import type { Plugin } from 'vite';
import {
  handleRobloxProxyRequest,
  type ProxyReq,
  type ProxyRes,
} from './robloxProxyHandler';

export interface RobloxProxyOptions {
  apiKey?: string;
}

export function robloxProxyPlugin(options: RobloxProxyOptions = {}): Plugin {
  const apiKey = (options.apiKey ?? '').trim();

  return {
    name: 'roblox-proxy-plugin',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url?.startsWith('/api/roblox/')) {
          void handleRobloxProxyRequest(
            req as ProxyReq,
            res as ProxyRes,
            next,
            apiKey
          );
        } else {
          next();
        }
      });
    },
    configurePreviewServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url?.startsWith('/api/roblox/')) {
          void handleRobloxProxyRequest(
            req as ProxyReq,
            res as ProxyRes,
            next,
            apiKey
          );
        } else {
          next();
        }
      });
    },
  };
}
