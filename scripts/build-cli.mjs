// Bundles the `reprobase` CLI into one ES module with no dependencies, packages/reprobase-cli/dist/reprobase.mjs.
// Copy it into a repository as .reprobase/reprobase.mjs (under the capsule harness, rule D7) and
// run it from bitbucket-pipelines.yml with `node .reprobase/reprobase.mjs run --all`.
import { build } from 'esbuild';
import { chmodSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const outfile = `${root}packages/reprobase-cli/dist/reprobase.mjs`;
await build({
  entryPoints: [`${root}packages/reprobase-cli/src/cli.ts`],
  outfile,
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  banner: { js: '#!/usr/bin/env node' },
  alias: {
    '@ripple/contracts': `${root}packages/contracts/src/index.ts`,
    '@ripple/capsule': `${root}packages/capsule/src/index.ts`,
  },
  legalComments: 'none',
  logLevel: 'warning',
});
chmodSync(outfile, 0o755);
const size = readFileSync(outfile).length;
console.log(`reprobase-cli: dist/reprobase.mjs ${(size / 1024).toFixed(0)} kB`);
