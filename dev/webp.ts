// Verifies the pure-JS lossless WebP decoder against the browser's decoder (canvas read-back) on real
// elevation tiles. Only meaningful in a browser that does not perturb canvas read-backs.
import { decodeWebpLossless } from '../src/data/webpLossless';

const TILES = ['14/8539/5779', '14/8539/5778', '14/8540/5779', '13/4269/2889', '12/2134/1444', '11/1067/722', '10/533/361', '9/266/180', '14/2620/6332', '14/14552/6451', '12/655/1583', '8/134/91', '14/8188/5448', '6/33/22'];
const log = (s: string) => (document.getElementById('log')!.textContent += s + '\n');

async function main() {
  const results: unknown[] = [];
  let allOk = true;
  for (const t of TILES) {
    const res = await fetch(`https://tiles.mapterhorn.com/${t}.webp`);
    if (!res.ok) { results.push({ t, http: res.status }); continue; }
    const bytes = new Uint8Array(await res.arrayBuffer());
    const t0 = performance.now();
    let img;
    try { img = decodeWebpLossless(bytes); } catch (e) { results.push({ t, error: String(e) }); allOk = false; continue; }
    const ms = performance.now() - t0;
    if (!img) { results.push({ t, notLossless: true }); allOk = false; continue; }
    const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/webp' }), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
    const cv = new OffscreenCanvas(bmp.width, bmp.height);
    const ctx = cv.getContext('2d', { willReadFrequently: true })!;
    ctx.drawImage(bmp, 0, 0);
    const ref = ctx.getImageData(0, 0, bmp.width, bmp.height).data;
    let diff = 0, maxd = 0;
    for (let i = 0; i < img.argb.length; i++) {
      const p = img.argb[i];
      const dr = Math.abs(((p >>> 16) & 255) - ref[i * 4]), dg = Math.abs(((p >>> 8) & 255) - ref[i * 4 + 1]), db = Math.abs((p & 255) - ref[i * 4 + 2]);
      if (dr | dg | db) { diff++; maxd = Math.max(maxd, dr, dg, db); }
    }
    const ok = img.width === bmp.width && img.height === bmp.height && diff === 0;
    if (!ok) allOk = false;
    results.push({ t, size: `${img.width}x${img.height}`, bytes: bytes.length, ms: +ms.toFixed(1), diffPixels: diff, maxChannelDiff: maxd });
    log(JSON.stringify(results[results.length - 1]));
  }
  (window as any).__result = { allOk, results };
  log(allOk ? 'ALL IDENTICAL' : 'MISMATCH');
  (window as any).__ready = true;
}
main().catch((e) => { log('ERROR ' + e.stack); (window as any).__result = { error: String(e) }; (window as any).__ready = true; });
