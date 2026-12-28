import { defineConfig, loadEnv } from 'vite';
import { robloxProxyPlugin } from './src/server/robloxProxyPlugin';
import { obsSyncPlugin } from './src/server/syncPlugin';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, '.', '');
  return {
    plugins: [
      robloxProxyPlugin({
        apiKey: env.ROBLOX_API_KEY,
      }),
      obsSyncPlugin(),
    ],
  };
});
