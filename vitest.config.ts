import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    maxWorkers: 4,
    setupFiles: ['./src/test/vitestSetup.ts'],
    exclude: [...configDefaults.exclude, 'e2e/**'],
    css: { include: [/\.css\?raw$/] },
  },
});
