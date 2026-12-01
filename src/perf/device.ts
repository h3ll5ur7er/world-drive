/**
 * Device classification for first-run defaults and the stats overlay.
 * Pure classification functions (testable) + a cached browser probe.
 */
import type { Quality, Settings } from '../core/types';

export type GpuClass = 'mobile' | 'apple' | 'apple-pro' | 'integrated' | 'integrated-old' | 'discrete' | 'software' | 'unknown';
export type DeviceTier = 'phone' | 'tablet' | 'pc-software' | 'pc-weak' | 'pc' | 'pc-strong';

export interface DeviceInfo {
  tier: DeviceTier;
  gpuClass: GpuClass;
  /** unmasked renderer string when the browser gives it ('' otherwise) */
  gpu: string;
  cores: number;
  /** GB, 0 = unknown (navigator.deviceMemory is Chromium-only and capped at 8) */
  memoryGB: number;
  dpr: number;
  coarsePointer: boolean;
  mobileUA: boolean;
  /** CSS px of the screen's short side */
  screenShort: number;
}

export function classifyGpu(s: string): GpuClass {
  if (!s) return 'unknown';
  if (/swiftshader|llvmpipe|softpipe|software|basic render|lavapipe/i.test(s)) return 'software';
  if (/mali|adreno|powervr|immortalis|xclipse|tegra|videocore|vivante|maleoon|sgx/i.test(s)) return 'mobile';
  if (/apple m\d+ (pro|max|ultra)/i.test(s)) return 'apple-pro';
  if (/apple/i.test(s)) return 'apple';
  if (/nvidia|geforce|rtx|gtx|quadro|radeon\s*(\(tm\)\s*)?(rx|pro|r9|vii|hd 7|r7)|arc\(tm\) a|arc a\d|firepro/i.test(s)) return 'discrete';
  // Intel 'HD Graphics' (no number) or 2000–5999 (Sandy Bridge … Broadwell), GMA: pre-2015 iGPUs
  if (/intel.*\bhd graphics(\s+[2-5]\d{3})?(?!\s*\d)/i.test(s) || /\bgma\b|g45|ironlake/i.test(s)) return 'integrated-old';
  if (/intel|uhd|iris|xe graphics|radeon\s*(\(tm\)\s*)?graphics|vega \d|amd custom gpu|radeon \d{3}m|mesa|adreno.*x1/i.test(s)) return 'integrated';
  return 'unknown';
}

export function classifyTier(i: Omit<DeviceInfo, 'tier'>): DeviceTier {
  const touchy = i.mobileUA || i.gpuClass === 'mobile' || (i.coarsePointer && i.gpuClass !== 'discrete');
  if (touchy && i.screenShort > 0 && i.screenShort < 600) return 'phone';
  if (touchy && (i.mobileUA || i.gpuClass === 'mobile' || i.gpuClass === 'apple')) return 'tablet';
  switch (i.gpuClass) {
    case 'software':
      return 'pc-software';
    case 'integrated-old':
      return 'pc-weak';
    case 'integrated':
      return i.cores > 0 && i.cores <= 4 ? 'pc-weak' : 'pc';
    case 'discrete':
    case 'apple-pro':
      return 'pc-strong';
    default:
      return 'pc';
  }
}

/** Settings overrides for a first-time player on this device. */
export function defaultsFor(i: DeviceInfo): Partial<Settings> {
  const weakMobile = { quality: 'low' as Quality, mirrors: false, traffic: 'light' as const, pedestrians: 'light' as const };
  switch (i.tier) {
    case 'phone':
      return weakMobile;
    case 'tablet':
      // big recent tablets (8 cores, ≥ 6 GB) manage medium; the rest like phones
      return i.cores >= 8 && (i.memoryGB === 0 || i.memoryGB >= 6) ? { ...weakMobile, quality: 'medium' } : weakMobile;
    case 'pc-software':
      return { ...weakMobile, pedestrians: 'off' };
    case 'pc-weak':
      return { quality: 'low', mirrors: false, traffic: 'light', pedestrians: 'light' };
    case 'pc':
      if (i.gpuClass === 'integrated') return { quality: 'medium', mirrors: false };
      if ((i.cores > 0 && i.cores <= 2) || (i.memoryGB > 0 && i.memoryGB <= 2)) return { quality: 'low', mirrors: false, traffic: 'light' };
      return {};
    case 'pc-strong':
      return { quality: 'high' };
  }
}

let cached: DeviceInfo | null = null;

/** Probe the browser once (creates and releases a throw-away WebGL context if `gl` is not given). */
export function detectDevice(gl?: WebGLRenderingContext | WebGL2RenderingContext | null): DeviceInfo {
  if (cached) return cached;
  const nav = typeof navigator !== 'undefined' ? (navigator as Navigator & { deviceMemory?: number; userAgentData?: { mobile?: boolean } }) : null;
  const ua = nav?.userAgent ?? '';
  const iPadAsMac = /Macintosh/.test(ua) && (nav?.maxTouchPoints ?? 0) > 1;
  const mobileUA = !!nav?.userAgentData?.mobile || /Android|iPhone|iPad|iPod|Mobile|Silk|Kindle/i.test(ua) || iPadAsMac;
  let coarse = false;
  try {
    coarse = matchMedia('(pointer: coarse)').matches && !matchMedia('(any-pointer: fine)').matches;
  } catch {
    /* no matchMedia */
  }
  const scr = typeof screen !== 'undefined' ? Math.min(screen.width, screen.height) : 0;
  const gpu = rendererString(gl);
  const base = {
    gpuClass: classifyGpu(gpu),
    gpu,
    cores: nav?.hardwareConcurrency ?? 0,
    memoryGB: nav?.deviceMemory ?? 0,
    dpr: typeof devicePixelRatio === 'number' ? devicePixelRatio : 1,
    coarsePointer: coarse,
    mobileUA,
    screenShort: scr,
  };
  cached = { ...base, tier: classifyTier(base) };
  return cached;
}

function rendererString(given?: WebGLRenderingContext | WebGL2RenderingContext | null): string {
  let gl = given ?? null;
  let own = false;
  try {
    if (!gl && typeof document !== 'undefined') {
      gl = document.createElement('canvas').getContext('webgl2', { failIfMajorPerformanceCaveat: false }) as WebGL2RenderingContext | null;
      own = true;
    }
    if (!gl) return '';
    // Chromium now unmasks RENDERER itself; older browsers need the debug extension (Brave/Firefox may still mask it)
    let s = String(gl.getParameter(gl.RENDERER) ?? '');
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    if (ext) {
      const u = String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) ?? '');
      if (u) s = u;
    }
    return s;
  } catch {
    return '';
  } finally {
    if (own && gl) gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
}

/** Short label for the overlay, e.g. "phone · Mali-G78 MP14 · 8c 8GB dpr2.6" */
export function deviceLabel(i: DeviceInfo): string {
  return `${i.tier} · ${shortGpu(i.gpu)} · ${i.cores || '?'}c ${i.memoryGB ? i.memoryGB + 'GB' : '?GB'} dpr${+i.dpr.toFixed(2)}`;
}

/** "ANGLE (NVIDIA, NVIDIA GeForce RTX 3070 (0x…) Direct3D11 …)" → "GeForce RTX 3070" */
export function shortGpu(gpu: string): string {
  if (!gpu) return '?gpu';
  const m = gpu.match(
    /(Mali-[\w-]+(?: MP\d+| MC\d+)?|Immortalis-[\w-]+|Adreno[^,)]*?\d{3,4}|PowerVR [\w ]+?(?=[,)]|$)|Xclipse \d+|Apple (?:M\d+(?: Pro| Max| Ultra)?|GPU)|GeForce [\w ]+?(?=\s*[,(]|\s+Direct|\s+OpenGL|$)|Quadro [\w ]+?(?=\s*[,(]|$)|Radeon[\w() ]*?(?=\s*[,(]|\s+Direct|\s+OpenGL|$)|Iris[^,(]*?(?=\s*[,(]|\s+Direct|$)|U?HD Graphics(?: \d+)?|Arc[^,(]*?(?=\s*[,(]|$)|SwiftShader|llvmpipe)/i,
  );
  const s = (m ? m[1] : gpu.replace(/^ANGLE \(/, '')).replace(/\(TM\)|\(R\)/gi, '').replace(/\s+/g, ' ').trim();
  return s.length > 24 ? s.slice(0, 24) : s;
}
