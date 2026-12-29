import { defineConfig } from 'vitest/config';
// The integration tests share one database.
export default defineConfig({ test: { include: ['test/**/*.test.ts'], fileParallelism: false, testTimeout: 30_000, hookTimeout: 30_000 } });
