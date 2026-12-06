#!/usr/bin/env node
/**
 * Scripted play-test in headless Chromium (software WebGL).
 *
 *   node scripts/play.mjs <url> "<step>;;<step>;;…" [--w=960] [--h=540] [--timeout=180000] [--novite] [--farble]
 *
 * Steps:  wait:<ms> | shot:<file.png> | key:<Code> | down:<Code> | up:<Code> | hold:<Code>:<ms>
 *         | eval:<js expression> (result printed) | evalfile:<path to a .js file holding one expression>
 *         | ready (wait for window.__ready)
 *         | tap:<x>,<y> (real touch tap; needs --touch) | touch:<x>,<y>,<ms> (press and hold)
 *         | resize:<w>x<h> (change the viewport, e.g. rotate the phone)
 *
 * Phone emulation:  --touch  → hasTouch + isMobile context (the game shows its touch controls after the
 *                   first tap); --dpr=<n> device scale factor (default 1).
 */
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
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
const [url, script = 'ready;;shot:shots/play.png'] = args.filter((a) => !a.startsWith('--'));
const timeout = Number(flags.timeout ?? 180000);
const proxy = process.env.HTTPS_PROXY || process.env.https_proxy;
const browser = await chromium.launch({
  args: ['--use-angle=swiftshader', '--use-gl=angle', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--autoplay-policy=no-user-gesture-required'],
  proxy: proxy ? { server: proxy, bypass: '127.0.0.1,localhost' } : undefined,
});
const touch = !!flags.touch;
const page = await browser.newPage({
  viewport: { width: Number(flags.w ?? 960), height: Number(flags.h ?? 540) },
  deviceScaleFactor: Number(flags.dpr ?? 1),
  ...(touch ? { hasTouch: true, isMobile: true } : {}),
});
/** dispatch a real touch press (touchstart → wait → touchend) through CDP, so pointer events follow too */
async function touchPress(x, y, ms) {
  const cdp = await page.context().newCDPSession(page);
  const pt = [{ x, y, id: 1, radiusX: 4, radiusY: 4, force: 1 }];
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: pt });
  await page.waitForTimeout(ms);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
}
let failed = false;
const quiet = /GPU stall|\[vite\]/;
page.on('console', (m) => !quiet.test(m.text()) && console.log(`[console.${m.type()}] ${m.text()}`));
page.on('pageerror', (e) => ((failed = true), console.log(`[pageerror] ${e.stack || e.message}`)));
if (flags.novite) await page.route('**/@vite/client', (r) => r.fulfill({ contentType: 'application/javascript', body: 'export const createHotContext=()=>({accept(){},dispose(){},prune(){},on(){},off(){},invalidate(){},send(){},data:{}});export const updateStyle=(id,css)=>{let s=document.querySelector(`style[data-id="${id}"]`);if(!s){s=document.createElement("style");s.dataset.id=id;document.head.appendChild(s);}s.textContent=css;};export const removeStyle=()=>{};export const injectQuery=(u)=>u;' }));
// --farble: imitate browsers that add fingerprinting noise to canvas read-backs (Brave, Safari, Firefox):
// flip the lowest bit of one colour channel in a random ~4 % of pixels.
if (flags.farble) {
  await page.addInitScript(() => {
    for (const proto of [OffscreenCanvasRenderingContext2D.prototype, CanvasRenderingContext2D.prototype]) {
      const orig = proto.getImageData;
      proto.getImageData = function (...a) {
        const img = orig.apply(this, a);
        const d = img.data;
        let seed = 12345;
        for (let i = 0; i < d.length; i += 4) {
          seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
          if (seed % 25 === 0) d[i + ((seed >>> 8) % 3)] ^= 1;
        }
        return img;
      };
    }
  });
}
await page.goto(url, { waitUntil: 'load', timeout });
for (const step of script.split(';;').map((s) => s.trim()).filter(Boolean)) {
  const i = step.indexOf(':');
  const cmd = i < 0 ? step : step.slice(0, i);
  const arg = i < 0 ? '' : step.slice(i + 1);
  try {
    if (cmd === 'ready') await page.waitForFunction(() => !!window.__ready, null, { timeout });
    else if (cmd === 'wait') await page.waitForTimeout(Number(arg));
    else if (cmd === 'shot') {
      mkdirSync(dirname(arg), { recursive: true });
      await page.screenshot({ path: arg });
      console.log(`[shot] ${arg}`);
    } else if (cmd === 'tap') {
      const [x, y] = arg.split(',').map(Number);
      if (touch) await page.touchscreen.tap(x, y);
      else await page.mouse.click(x, y);
    } else if (cmd === 'touch') {
      const [x, y, ms] = arg.split(',').map(Number);
      await touchPress(x, y, ms || 300);
    } else if (cmd === 'resize') {
      const [w, h] = arg.split('x').map(Number);
      await page.setViewportSize({ width: w, height: h });
    } else if (cmd === 'key') await page.keyboard.press(arg);
    else if (cmd === 'down') await page.keyboard.down(arg);
    else if (cmd === 'up') await page.keyboard.up(arg);
    else if (cmd === 'hold') {
      const [code, ms] = arg.split(':');
      await page.keyboard.down(code);
      await page.waitForTimeout(Number(ms));
      await page.keyboard.up(code);
    } else if (cmd === 'eval') console.log(`[eval] ${JSON.stringify(await page.evaluate(arg))}`);
    else if (cmd === 'evalfile') console.log(`[eval] ${JSON.stringify(await page.evaluate(readFileSync(arg, 'utf8')))}`);
    else console.log(`[play] unknown step ${step}`);
  } catch (e) {
    console.log(`[play] step "${step}" failed: ${e.message}`);
    failed = true;
  }
}
await browser.close();
process.exit(failed ? 1 : 0);
