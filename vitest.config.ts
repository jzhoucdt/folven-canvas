import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    maxWorkers: 4,
    css: { include: [/\.css\?raw$/] },
    setupFiles: ['./src/test/vitestSetup.ts', './src/test/preloadLazyRenderers.ts'],
    exclude: [...configDefaults.exclude, 'e2e/**'],
  },
});
