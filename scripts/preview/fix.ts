/**
 * npm run demo:fix -- SUP-1 [--build local]
 *
 * The developer's side of the local preview. Runs the real `reprobase` CLI on the ticket's
 * capsule against the code at this checkout. If it passes, the fix ships to the preview store:
 * Break the store stops breaking with that trouble until you press Reset store (or Reset demo).
 * If it still fails, nothing ships. Needs `npm run demo:preview` running (PORT, default 5173).
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const PREVIEW_TOKEN = 'rpb_preview';
const root = fileURLToPath(new URL('../../', import.meta.url));
const port = Number(process.env['PORT'] ?? 5173);
const endpoint = `http://localhost:${port}`;
const auth = { Authorization: `Bearer ${PREVIEW_TOKEN}` };

const args = process.argv.slice(2);
const target = args.find((arg) => !arg.startsWith('-'));
const buildAt = args.indexOf('--build');
const build = buildAt >= 0 ? (args[buildAt + 1] ?? 'local') : 'local';
if (target === undefined) {
  console.error('usage: npm run demo:fix -- <ISSUE-KEY or cap_id> [--build local|1.4|1.5]');
  process.exit(2);
}

async function capsuleFor(key: string): Promise<{ issueKey: string | null; capsuleId: string }> {
  if (/^cap_[0-9a-f]{16}$/.test(key)) return { issueKey: null, capsuleId: key };
  let response: Response;
  try {
    response = await fetch(`${endpoint}/v1/demo/tickets/${encodeURIComponent(key.toUpperCase())}`, { headers: auth });
  } catch {
    console.error(`demo:fix: nothing answers at ${endpoint}. Start the demo first: npm run demo:preview`);
    process.exit(2);
  }
  const body = (await response.json()) as { capsuleId?: string | null };
  if (typeof body.capsuleId !== 'string') {
    console.error(`demo:fix: ${key} has no capsule yet. Open it in the Demo Lab and press Reproduce first.`);
    process.exit(2);
  }
  return { issueKey: key.toUpperCase(), capsuleId: body.capsuleId };
}

const { issueKey, capsuleId } = await capsuleFor(target);
console.log(`$ reprobase run ${capsuleId} --build ${build}\n`);
const run = spawnSync(process.execPath, [`${root}packages/reprobase-cli/src/cli.ts`, 'run', capsuleId, '--build', build, '--adapter', `${root}scripts/preview/adapter.mjs`, '--endpoint', endpoint], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, REPROBASE_TOKEN: PREVIEW_TOKEN },
});
if (run.status !== 0) {
  console.log(`\ndemo:fix: the capsule does not pass on build ${build}, so nothing ships.`);
  process.exit(run.status ?? 1);
}
if (issueKey === null) {
  console.log('\ndemo:fix: it passes. Pass the issue key instead of the capsule id to ship the fix to the store.');
  process.exit(0);
}
const shipped = await fetch(`${endpoint}/v1/demo/ship`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ issueKey }) });
const result = (await shipped.json()) as { ok: boolean; message: string };
console.log(`\ndemo:fix: ${result.message}`);
if (result.ok) console.log('Go back to the Demo Lab and pay with the same trouble: it goes through now.');
process.exit(result.ok ? 0 : 1);
