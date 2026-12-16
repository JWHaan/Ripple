import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
await build({
  configFile: false,
  root: fileURLToPath(new URL('../apps/gate/src/frontend', import.meta.url)),
  base: './',
  plugins: [svelte()],
  resolve: { alias: { '@forge/bridge': fileURLToPath(new URL('./bridge.js', import.meta.url)) } },
  build: { outDir: fileURLToPath(new URL('./panel', import.meta.url)), emptyOutDir: true, target: 'es2022' },
  logLevel: 'warn',
});
console.log('built');
