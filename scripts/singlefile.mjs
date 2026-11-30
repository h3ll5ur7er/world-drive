#!/usr/bin/env node
/**
 * Post-build: inline the JS and CSS of dist/index.html into one self-contained
 * file (dist-standalone/world-drive.html) that runs straight from disk
 * (double-click, no web server) — map data is still streamed from the internet.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const dist = resolve('dist');
let html = readFileSync(resolve(dist, 'index.html'), 'utf8');

html = html.replace(/<link rel="stylesheet"[^>]*href="\.\/([^"]+)"[^>]*>/g, (_m, href) => {
  const css = readFileSync(resolve(dist, href), 'utf8');
  return `<style>${css.replace(/<\/style/g, '<\\/style')}</style>`;
});
html = html.replace(/<script type="module"[^>]*src="\.\/([^"]+)"[^>]*><\/script>/g, (_m, src) => {
  const js = readFileSync(resolve(dist, src), 'utf8');
  // a literal "</script" inside the bundle would end the inline script early
  return `<script type="module">${js.replace(/<\/script/g, '<\\/script')}</script>`;
});
html = html.replace(/<link rel="modulepreload"[^>]*>/g, '');

if (/(src|href)="\.\/assets\//.test(html)) {
  console.error('singlefile: some assets were not inlined');
  process.exit(1);
}
mkdirSync('dist-standalone', { recursive: true });
writeFileSync('dist-standalone/world-drive.html', html);
console.log(`dist-standalone/world-drive.html  ${(html.length / 1e6).toFixed(2)} MB`);
