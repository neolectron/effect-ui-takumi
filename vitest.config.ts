import { defineConfig } from 'vitest/config';

// Vitest requires its configuration as a default export.
// oxlint-disable-next-line import/no-default-export
export default defineConfig({
  test: { include: ['src/**/*.test.ts'], testTimeout: 30_000 },
});
