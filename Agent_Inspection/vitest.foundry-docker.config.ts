import { defineConfig } from 'vitest/config';

/** Needs a running Docker engine and the images from `npm run foundry -- images`. */
export default defineConfig({
  test: { include: ['tests/foundry/docker/**/*.test.ts'], testTimeout: 180_000, hookTimeout: 180_000, fileParallelism: false },
});
