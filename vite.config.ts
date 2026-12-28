import { defineConfig } from 'vite';
import { robloxProxyPlugin } from './src/server/robloxProxyPlugin';

export default defineConfig({
  plugins: [robloxProxyPlugin()],
});
