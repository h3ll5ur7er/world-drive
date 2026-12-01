/**
 * On-demand scene audit (developer tool, not per frame): triangles / draw calls per category,
 * visible vs total, shadow casters, the heaviest meshes, and an overdraw estimate.
 */
import * as THREE from 'three';

export const CATEGORIES = [
  'terrain-near',
  'terrain-far',
  'roads',
  'buildings',
  'trees',
  'water',
  'traffic',
  'pedestrians',
  'signs',
  'car',
  'sky',
  'other',
] as const;
export type Category = (typeof CATEGORIES)[number];

export interface AuditRow {
  category: string;
  meshes: number;
  drawCalls: number;
  triangles: number;
  instances: number;
  visMeshes: number;
  visDrawCalls: number;
  visTriangles: number;
  visInstances: number;
  /** triangles of visible-flagged casters inside the sun's shadow frustum (rendered again into the shadow map) */
  shadowTriangles: number;
  shadowDrawCalls: number;
  /** overdraw pass: average layers per pixel of this category, share of the screen it covers */
  overdrawAvg?: number;
  coverage?: number;
}

export interface OverdrawResult {
  width: number;
  height: number;
  /** fragments per pixel with depth test off ≈ fragments shaded with log depth (no early-Z) */
  avg: number;
  p50: number;
  p95: number;
  max: number;
  /** fraction of pixels with no geometry */
  empty: number;
  /** estimated fragments per frame at the current drawing-buffer size, millions (main pass only) */
  fragmentsM: number;
  ms: number;
}

export interface AuditResult {
  camera: { x: number; y: number; z: number; far: number; fov: number };
  rows: AuditRow[];
  total: AuditRow;
  /** heaviest visible meshes */
  top: { path: string; category: string; visTriangles: number; instances: number; drawCalls: number }[];
  shadow: { mapSize: number; casters: number } | null;
  overdraw: OverdrawResult | null;
  ms: number;
}

export interface AuditOptions {
  /** run the overdraw pass (default true) */
  overdraw?: boolean;
  /** also per category (one extra small render each; default true) */
  overdrawPerCategory?: boolean;
  /** width of the overdraw target in pixels (default 320) */
  overdrawWidth?: number;
  topN?: number;
}

type Renderable = THREE.Mesh | THREE.Line | THREE.Points | THREE.Sprite;

export interface Entry {
  obj: Renderable;
  cat: Category;
  path: string;
  draws: number;
  tris: number;
  inst: number;
  vis: boolean;
}

const TREE_RE = /tree|forest|foliage|leaf|leaves|canopy|impostor|billboard|vegetation/i;

/** category from an object's own name / material (null → inherit the parent's) */
function ownCategory(o: THREE.Object3D): Category | null {
  const n = o.name;
  const mat = (o as THREE.Mesh).material;
  const mn = mat && !Array.isArray(mat) ? (mat as THREE.Material).name : '';
  if (TREE_RE.test(n) || TREE_RE.test(mn)) return 'trees';
  if (!n) return null;
  if (n === 'terrain-near') return 'terrain-near';
  if (n === 'terrain-far') return 'terrain-far';
  if (n === 'terrain') return 'terrain-near';
  if (n === 'roads' || n.startsWith('road')) return 'roads';
  if (n.startsWith('building')) return 'buildings';
  if (n === 'water' || n.startsWith('water')) return 'water';
  if (n.startsWith('traffic')) return 'traffic';
  if (n.startsWith('pedestrian')) return 'pedestrians';
  if (n.startsWith('signs') || n.startsWith('signal')) return 'signs';
  if (n === 'car' || n.startsWith('car-') || n === 'skidmarks' || n === 'tyresmoke' || n.startsWith('driver-')) return 'car';
  if (n === 'sky') return 'sky';
  return null;
}

function triangleCount(o: Renderable): { tris: number; draws: number } {
  const g = (o as THREE.Mesh).geometry as THREE.BufferGeometry | undefined;
  if (!g) return { tris: 0, draws: 0 };
  const idx = g.index;
  const pos = g.getAttribute('position');
  let n = idx ? idx.count : pos ? pos.count : 0;
  n = Math.min(n, g.drawRange.count === Infinity ? n : g.drawRange.count);
  const isMesh = (o as THREE.Mesh).isMesh;
  const prims = isMesh ? n / 3 : 0;
  const mat = (o as THREE.Mesh).material;
  const draws = Array.isArray(mat) ? Math.max(1, g.groups.length) : 1;
  return { tris: Math.floor(prims), draws };
}

export function auditScene(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera, opts: AuditOptions = {}): AuditResult {
  const t0 = performance.now();
  scene.updateMatrixWorld();
  camera.updateMatrixWorld();
  const frustum = new THREE.Frustum().setFromProjectionMatrix(
    new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
    camera.coordinateSystem,
  );
  // the sun's shadow camera (updated during the last render)
  let sun: THREE.DirectionalLight | null = null;
  scene.traverse((o) => {
    const l = o as THREE.DirectionalLight;
    if (!sun && l.isDirectionalLight && l.castShadow) sun = l;
  });
  const sunL = sun as THREE.DirectionalLight | null;
  const shadowFrustum = sunL && renderer.shadowMap.enabled ? sunL.shadow.getFrustum() : null;

  const entries: Entry[] = [];
  const walk = (o: THREE.Object3D, parentCat: Category, visible: boolean, path: string): void => {
    const cat = ownCategory(o) ?? parentCat;
    const vis = visible && o.visible;
    const p = o.name ? (path ? `${path}/${o.name}` : o.name) : path;
    const r = o as Renderable;
    if ((r as THREE.Mesh).isMesh || (r as THREE.Line).isLine || (r as THREE.Points).isPoints || (r as THREE.Sprite).isSprite) {
      const { tris, draws } = (r as THREE.Sprite).isSprite ? { tris: 2, draws: 1 } : triangleCount(r);
      const im = r as unknown as THREE.InstancedMesh;
      const inst = im.isInstancedMesh ? im.count : instancedGeometryCount((r as THREE.Mesh).geometry);
      const label = p || `${o.type}#${o.id}`;
      entries.push({ obj: r, cat, path: label, draws: inst > 0 ? draws : 0, tris: tris * inst, inst, vis });
    }
    for (const c of o.children) walk(c, cat, vis, p);
  };
  for (const c of scene.children) walk(c, 'other', true, '');

  const rows = new Map<string, AuditRow>();
  const row = (c: string): AuditRow => {
    let r = rows.get(c);
    if (!r) {
      r = { category: c, meshes: 0, drawCalls: 0, triangles: 0, instances: 0, visMeshes: 0, visDrawCalls: 0, visTriangles: 0, visInstances: 0, shadowTriangles: 0, shadowDrawCalls: 0 };
      rows.set(c, r);
    }
    return r;
  };
  for (const c of CATEGORIES) row(c);
  let casters = 0;
  const visibleEntries: { e: Entry; visTris: number }[] = [];
  for (const e of entries) {
    const r = row(e.cat);
    r.meshes++;
    r.drawCalls += e.draws;
    r.triangles += e.tris;
    r.instances += e.inst;
    const inFrustum = !e.obj.frustumCulled || safeIntersects(frustum, e.obj);
    e.vis = e.vis && camera.layers.test(e.obj.layers) && inFrustum;
    if (e.vis && e.draws > 0) {
      r.visMeshes++;
      r.visDrawCalls += e.draws;
      r.visTriangles += e.tris;
      r.visInstances += e.inst;
      visibleEntries.push({ e, visTris: e.tris });
    }
    if (shadowFrustum && e.obj.castShadow && e.draws > 0 && isVisibleChain(e.obj) && (!e.obj.frustumCulled || safeIntersects(shadowFrustum, e.obj))) {
      r.shadowTriangles += e.tris;
      r.shadowDrawCalls += e.draws;
      casters++;
    }
  }
  const out = [...rows.values()].filter((r) => r.meshes > 0);
  const total = out.reduce(
    (a, r) => {
      for (const k of Object.keys(a) as (keyof AuditRow)[]) if (k !== 'category' && typeof r[k] === 'number') (a[k] as number) += r[k] as number;
      return a;
    },
    { category: 'TOTAL', meshes: 0, drawCalls: 0, triangles: 0, instances: 0, visMeshes: 0, visDrawCalls: 0, visTriangles: 0, visInstances: 0, shadowTriangles: 0, shadowDrawCalls: 0 } as AuditRow,
  );
  visibleEntries.sort((a, b) => b.visTris - a.visTris);
  const top = visibleEntries.slice(0, opts.topN ?? 15).map(({ e }) => ({ path: e.path, category: e.cat, visTriangles: e.tris, instances: e.inst, drawCalls: e.draws }));

  let overdraw: OverdrawResult | null = null;
  if (opts.overdraw !== false) {
    overdraw = measureOverdraw(renderer, scene, camera, entries, opts.overdrawWidth ?? 320);
    if (opts.overdrawPerCategory !== false) {
      for (const r of out) {
        if (r.visTriangles === 0) continue;
        const od = measureOverdraw(renderer, scene, camera, entries, opts.overdrawWidth ?? 320, r.category);
        r.overdrawAvg = round(od.avg, 3);
        r.coverage = round(1 - od.empty, 3);
      }
    }
  }
  const c = camera as THREE.PerspectiveCamera;
  return {
    camera: { x: round(c.position.x, 1), y: round(c.position.y, 1), z: round(c.position.z, 1), far: c.far, fov: c.fov },
    rows: out,
    total,
    top,
    shadow: sunL ? { mapSize: sunL.shadow.mapSize.x, casters } : null,
    overdraw,
    ms: round(performance.now() - t0, 1),
  };
}

/** instances drawn by an InstancedBufferGeometry on a plain Mesh (1 for ordinary geometry) */
function instancedGeometryCount(g: THREE.BufferGeometry | undefined): number {
  const ig = g as THREE.InstancedBufferGeometry | undefined;
  if (!ig || !ig.isInstancedBufferGeometry) return 1;
  let n = Infinity;
  for (const k in ig.attributes) {
    const a = ig.attributes[k] as THREE.InstancedBufferAttribute | THREE.InterleavedBufferAttribute;
    if ((a as THREE.InstancedBufferAttribute).isInstancedBufferAttribute) n = Math.min(n, a.count);
  }
  return Math.max(0, Math.min(ig.instanceCount, n === Infinity ? 1 : n));
}

function isVisibleChain(o: THREE.Object3D): boolean {
  for (let p: THREE.Object3D | null = o; p; p = p.parent) if (!p.visible) return false;
  return true;
}

function safeIntersects(f: THREE.Frustum, o: THREE.Object3D): boolean {
  try {
    return f.intersectsObject(o);
  } catch {
    return true;
  }
}

const odMats = new Map<THREE.Side, THREE.MeshBasicMaterial>();
function overdrawMaterial(side: THREE.Side): THREE.MeshBasicMaterial {
  let m = odMats.get(side);
  if (!m) {
    m = new THREE.MeshBasicMaterial({
      color: new THREE.Color().setRGB(1 / 255, 1 / 255, 1 / 255, THREE.LinearSRGBColorSpace),
      blending: THREE.AdditiveBlending,
      depthTest: false,
      depthWrite: false,
      transparent: true,
      fog: false,
      toneMapped: false,
      side,
    });
    m.name = 'perf-overdraw';
    odMats.set(side, m);
  }
  return m;
}

/**
 * Render the scene once into a small target with a flat additive material and depth test off;
 * the red channel then counts the fragments rasterised per pixel. Restores all state.
 * `only`: count just this category (the others are hidden for the pass).
 */
export function measureOverdraw(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
  entries: Entry[],
  width: number,
  only?: string,
): OverdrawResult {
  const t0 = performance.now();
  const size = renderer.getDrawingBufferSize(new THREE.Vector2());
  const aspect = size.x / Math.max(1, size.y);
  const w = Math.max(16, Math.round(width));
  const h = Math.max(16, Math.round(w / aspect));
  const rt = new THREE.WebGLRenderTarget(w, h, { type: THREE.UnsignedByteType, depthBuffer: false, samples: 0 });

  // save state
  const prevTarget = renderer.getRenderTarget();
  const prevClear = renderer.getClearColor(new THREE.Color());
  const prevAlpha = renderer.getClearAlpha();
  const prevAutoClear = renderer.autoClear;
  const prevShadowAuto = renderer.shadowMap.autoUpdate;
  const prevBg = scene.background;
  const prevOverride = scene.overrideMaterial;
  const prevAutoReset = renderer.info.autoReset;
  const swapped: [THREE.Mesh, THREE.Material | THREE.Material[]][] = [];
  const hidden: THREE.Object3D[] = [];
  try {
    for (const e of entries) {
      const o = e.obj as THREE.Mesh;
      if (!o.visible) continue;
      if (!o.isMesh || (only && e.cat !== only)) {
        o.visible = false;
        hidden.push(o);
        continue;
      }
      const m = o.material;
      const side = (Array.isArray(m) ? m[0]?.side : m?.side) ?? THREE.FrontSide;
      swapped.push([o, m]);
      o.material = overdrawMaterial(side);
    }
    scene.background = null;
    scene.overrideMaterial = null;
    renderer.shadowMap.autoUpdate = false;
    renderer.info.autoReset = true;
    renderer.autoClear = true;
    renderer.setRenderTarget(rt);
    renderer.setClearColor(0x000000, 0);
    renderer.clear(true, true, true);
    renderer.render(scene, camera);
    const px = new Uint8Array(w * h * 4);
    renderer.readRenderTargetPixels(rt, 0, 0, w, h, px);
    const hist = new Uint32Array(256);
    for (let i = 0; i < px.length; i += 4) hist[px[i]]++;
    const n = w * h;
    let sum = 0;
    let max = 0;
    for (let v = 0; v < 256; v++) {
      sum += v * hist[v];
      if (hist[v]) max = v;
    }
    const pct = (q: number) => {
      let acc = 0;
      for (let v = 0; v < 256; v++) {
        acc += hist[v];
        if (acc >= q * n) return v;
      }
      return 255;
    };
    const avg = sum / n;
    return {
      width: w,
      height: h,
      avg: round(avg, 3),
      p50: pct(0.5),
      p95: pct(0.95),
      max,
      empty: round(hist[0] / n, 3),
      fragmentsM: round((avg * size.x * size.y) / 1e6, 2),
      ms: round(performance.now() - t0, 1),
    };
  } finally {
    for (const [o, m] of swapped) o.material = m;
    for (const o of hidden) o.visible = true;
    scene.background = prevBg;
    scene.overrideMaterial = prevOverride;
    renderer.shadowMap.autoUpdate = prevShadowAuto;
    renderer.info.autoReset = prevAutoReset;
    renderer.autoClear = prevAutoClear;
    renderer.setRenderTarget(prevTarget);
    renderer.setClearColor(prevClear, prevAlpha);
    rt.dispose();
  }
}

function round(v: number, d: number): number {
  const k = 10 ** d;
  return Math.round(v * k) / k;
}
