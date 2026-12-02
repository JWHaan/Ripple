import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const root = fileURLToPath(new URL('../..', import.meta.url));

export default defineConfig({
  root,
  resolve: {
    alias: [
      // The sources, not dist/: a change to the contracts is tested without building them first.
      { find: /^@ripple\/contracts$/, replacement: `${root}packages/contracts/src/index.ts` },
    ],
  },
  test: {
    include: ['tests/verification/**/*.spec.ts'],
    // The apps log every decision. Set RIPPLE_LOGS=1 to see it.
    silent: process.env['RIPPLE_LOGS'] !== '1',
    testTimeout: 30_000,
  },
});
