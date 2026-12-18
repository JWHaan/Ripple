#!/usr/bin/env node
/**
 * npm run demo: the whole local demo with one command.
 *
 * Checks Node, builds what the previews import, then starts the Demo Lab (5173) and the sign-off
 * board (5180) side by side and prints where to open them. Ctrl+C stops both.
 *
 * Plain JavaScript on purpose: on a Node too old for the TypeScript the previews are written in,
 * it must still run far enough to say so (check-node.mjs).
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import './check-node.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const fail = (lines) => {
  console.error(['', ...lines, ''].join('\n'));
  process.exit(1);
};

if (!existsSync(`${root}node_modules`)) fail(['Dependencies are not installed yet. Run "npm ci" first, then "npm run demo".']);

console.log('Building the shared contracts…');
const built = spawnSync(npm, ['run', '--silent', 'build'], { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' });
if (built.status !== 0) fail(['"npm run build" failed; see above.']);

const port = Number(process.env['PORT'] ?? 5173);
const children = [];
let stopping = false;
const stop = (code) => {
  if (stopping) return;
  stopping = true;
  for (const child of children) {
    // Each preview runs in its own process group, so this stops npm and the server under it.
    try {
      if (process.platform === 'win32') child.kill();
      else process.kill(-child.pid, 'SIGTERM');
    } catch {
      // Already gone.
    }
  }
  process.exit(code);
};

const ready = new Set();
function banner() {
  console.log([
    '',
    '  Ripple demo is running:',
    `    Demo Lab        http://localhost:${port}/demo-lab/`,
    '    Sign-off board  http://localhost:5180/board',
    '',
    '  Walkthrough: docs/run-the-demo.md   Stop: Ctrl+C',
    '',
  ].join('\n'));
}

function start(name, script, readyWhen) {
  const child = spawn(npm, ['run', '--silent', script], { cwd: root, env: { ...process.env, PORT: String(port) }, shell: process.platform === 'win32', detached: process.platform !== 'win32' });
  const prefix = (chunk) => chunk.toString().split('\n').filter((l) => l.trim() !== '').map((l) => `[${name}] ${l}`).join('\n');
  child.stdout.on('data', (c) => {
    console.log(prefix(c));
    if (!ready.has(name) && readyWhen.test(c.toString())) {
      ready.add(name);
      if (ready.size === 2) banner();
    }
  });
  child.stderr.on('data', (c) => console.error(prefix(c)));
  child.on('exit', (code) => {
    if (stopping) return;
    console.error(`\n[${name}] stopped (exit ${code}). Stopping the demo.`);
    stop(code ?? 1);
  });
  children.push(child);
}

start('demo-lab', 'demo:preview', /Reprobase preview:/);
start('board', 'demo:board', /gate preview on/);
process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));

