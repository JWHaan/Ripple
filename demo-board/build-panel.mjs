import { build } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
await build({
  configFile: false,
  root: new URL('../apps/gate/src/frontend', import.meta.url).pathname,
  base: './',
  plugins: [svelte()],
  resolve: { alias: { '@forge/bridge': new URL('./bridge.js', import.meta.url).pathname } },
  build: { outDir: new URL('./panel', import.meta.url).pathname, emptyOutDir: true, target: 'es2022' },
  logLevel: 'warn',
});
console.log('built');
