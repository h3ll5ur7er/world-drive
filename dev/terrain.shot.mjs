#!/usr/bin/env node
/**
 * Headless screenshot / smoke-test helper.
 *
 *   node scripts/shot.mjs <url> [out.png] [--wait=ms] [--ready=globalName] [--w=1280] [--h=720]
 *                         [--eval="js expression"] [--keys="KeyW:2000,KeyA:500"] [--timeout=ms]
 *
 * Launches Chromium with software WebGL (SwiftShader) and the session's HTTPS
 * proxy, opens the URL, waits until `window[ready]` is truthy (default
 * `__ready`, falls back to --wait ms if it never appears), optionally holds
 * keys, evaluates an expression (result printed as JSON), takes a screenshot
 * and prints all console output / page errors.
 * Exit code 1 if the page threw an uncaught error.
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
let chromium;
try {
  ({ chromium } = require('playwright'));
} catch {
  ({ chromium } = require('/opt/node-tools/node_modules/playwright'));
}

const args = process.argv.slice(2);
const flags = Object.fromEntries(
  args.filter((a) => a.startsWith('--')).map((a) => {
    const i = a.indexOf('=');
    return i < 0 ? [a.slice(2), 'true'] : [a.slice(2, i), a.slice(i + 1)];
  }),
);
const pos = args.filter((a) => !a.startsWith('--'));
const url = pos[0] ?? 'http://127.0.0.1:5173/';
const out = pos[1] ?? 'shots/shot.png';
const wait = Number(flags.wait ?? 3000);
const timeout = Number(flags.timeout ?? 90000);
const ready = flags.ready ?? '__ready';

const proxy = process.env.HTTPS_PROXY || process.env.https_proxy;
const browser = await chromium.launch({
  args: [
    '--use-angle=swiftshader',
    '--use-gl=angle',
    '--enable-unsafe-swiftshader',
    '--ignore-gpu-blocklist',
    '--enable-webgl',
    '--autoplay-policy=no-user-gesture-required',
  ],
  proxy: proxy ? { server: proxy, bypass: '127.0.0.1,localhost' } : undefined,
});
const page = await browser.newPage({
  viewport: { width: Number(flags.w ?? 1280), height: Number(flags.h ?? 720) },
  deviceScaleFactor: 1,
});
let failed = false;
page.on('console', (m) => console.log(`[console.${m.type()}] ${m.text()}`));
page.on('pageerror', (e) => {
  failed = true;
  console.log(`[pageerror] ${e.stack || e.message}`);
});
page.on('requestfailed', (r) => console.log(`[requestfailed] ${r.url()} ${r.failure()?.errorText}`));

// terrain harness: block the Vite client so HMR / server restarts caused by other agents don't reload the page mid-test
await page.route('**/@vite/client', (r) => r.fulfill({ status: 200, contentType: 'text/javascript', body: 'export {}' }));
await page.goto(url, { waitUntil: 'load', timeout });
try {
  await page.waitForFunction((name) => !!window[name], ready, { timeout });
  console.log(`[shot] window.${ready} is set`);
} catch {
  console.log(`[shot] window.${ready} never became truthy within ${timeout} ms`);
}
if (flags.keys) {
  await page.mouse.click(10, 10).catch(() => {});
  for (const part of flags.keys.split(',')) {
    const [key, ms] = part.split(':');
    await page.keyboard.down(key);
    await page.waitForTimeout(Number(ms ?? 500));
    await page.keyboard.up(key);
  }
}
await page.waitForTimeout(wait);
if (flags.eval) {
  try {
    const result = await page.evaluate(flags.eval);
    console.log(`[eval] ${JSON.stringify(result)}`);
  } catch (e) {
    console.log(`[eval error] ${e.message}`);
  }
}
const { mkdirSync } = await import('node:fs');
const { dirname } = await import('node:path');
mkdirSync(dirname(out), { recursive: true });
await page.screenshot({ path: out });
console.log(`[shot] saved ${out}`);
await browser.close();
process.exit(failed ? 1 : 0);
