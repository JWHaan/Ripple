/**
 * Stops with a clear message on a Node older than 24. Runs before `npm ci` / `npm install`
 * (preinstall) and before `npm run demo`, because on Node 22 the TypeScript previews and tests
 * fail with errors that do not say "wrong Node version". Plain JavaScript so it runs on any Node.
 */
const REQUIRED = 24;
const major = Number(process.versions.node.split('.')[0]);
if (major < REQUIRED) {
  console.error([
    '',
    `Ripple needs Node ${REQUIRED} or newer. This is Node ${process.versions.node}.`,
    'Install Node 24 from https://nodejs.org, or run "nvm install" in this folder (it reads .nvmrc),',
    'then run the command again.',
    '',
  ].join('\n'));
  process.exit(1);
}
