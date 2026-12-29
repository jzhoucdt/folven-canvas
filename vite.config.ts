import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { pdfjsClassicWorkerPlugin, pdfjsWasmAssetsPlugin } from './scripts/pdfjsCompatPlugin.mjs';

export default defineConfig({
  plugins: [react(), tailwindcss(), pdfjsClassicWorkerPlugin(), pdfjsWasmAssetsPlugin()],
  build: {
    target: ['es2020', 'chrome83'],
    cssTarget: 'chrome83',
  },
  worker: {
    format: 'iife',
    plugins: () => [pdfjsClassicWorkerPlugin()],
  },
  server: {
    port: 5173,
    strictPort: true,
    proxy: { '/api': { target: 'http://127.0.0.1:8765', changeOrigin: true } },
    watch: {
      ignored: ['**/server/.venv/**', '**/src-tauri/target/**', '**/.venv/**'],
    },
  },
});
