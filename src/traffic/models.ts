/**
 * Low-poly traffic vehicle bodies (≈ 500–900 triangles each), built in code.
 *
 * Each style is ONE BufferGeometry (drawn as one InstancedMesh) with
 *   position, normal, color   — flat shaded, sRGB→linear colours
 *   aMat (vec3)               — x = part id, y = roughness, z = metalness
 * Part ids (see PART): paint takes the per-instance colour; lamps glow from
 * per-instance light state in the shader (render.ts).
 *
 * Frame: origin on the ground at the middle of the body length, -Z forward, +X right.
 */
import * as THREE from 'three';

export const PART = {
  paint: 0,
  fixed: 1,
  head: 2,
  tail: 3,
  indL: 4,
  indR: 5,
} as const;

export interface BodyStyle {
  name: string;
  geometry: THREE.BufferGeometry;
  length: number;
  width: number;
  height: number;
  wheelbase: number;
  /** relative spawn weight */
  weight: number;
  accel: number;
  speed: number;
  /** z of the front / rear axle (model frame) */
  axleF: number;
  axleR: number;
  /** palette to pick paint from ('car' | 'van' | 'truck') */
  palette: 'car' | 'van' | 'truck';
}

const C = new THREE.Color();

class Builder {
  pos: number[] = [];
  nor: number[] = [];
  col: number[] = [];
  mat: number[] = [];

  tri(ax: number, ay: number, az: number, bx: number, by: number, bz: number, cx: number, cy: number, cz: number, color: number, part: number, rough: number, metal: number): void {
    const ux = bx - ax, uy = by - ay, uz = bz - az;
    const vx = cx - ax, vy = cy - ay, vz = cz - az;
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const l = Math.hypot(nx, ny, nz);
    if (l < 1e-9) return;
    nx /= l; ny /= l; nz /= l;
    C.setHex(color);
    this.pos.push(ax, ay, az, bx, by, bz, cx, cy, cz);
    for (let i = 0; i < 3; i++) {
      this.nor.push(nx, ny, nz);
      this.col.push(C.r, C.g, C.b);
      this.mat.push(part, rough, metal);
    }
  }

  /** Quad a,b,c,d (counter-clockwise seen from outside). */
  quad(a: number[], b: number[], c: number[], d: number[], color: number, part: number, rough = 0.5, metal = 0): void {
    this.tri(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2], color, part, rough, metal);
    this.tri(a[0], a[1], a[2], c[0], c[1], c[2], d[0], d[1], d[2], color, part, rough, metal);
  }

  /** Axis-aligned box centred at (x,y,z) with full sizes; `skip` bit mask: 1 bottom, 2 top, 4 back(+z), 8 front(-z). */
  box(x: number, y: number, z: number, sx: number, sy: number, sz: number, color: number, part: number, rough = 0.5, metal = 0, skip = 1): void {
    const x0 = x - sx / 2, x1 = x + sx / 2, y0 = y - sy / 2, y1 = y + sy / 2, z0 = z - sz / 2, z1 = z + sz / 2;
    const q = (a: number[], b: number[], c: number[], d: number[]) => this.quad(a, b, c, d, color, part, rough, metal);
    if (!(skip & 8)) q([x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [x1, y0, z0]); // front (-z)
    if (!(skip & 4)) q([x1, y0, z1], [x1, y1, z1], [x0, y1, z1], [x0, y0, z1]); // back
    q([x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]); // right
    q([x0, y0, z1], [x0, y1, z1], [x0, y1, z0], [x0, y0, z0]); // left
    if (!(skip & 2)) q([x0, y1, z0], [x0, y1, z1], [x1, y1, z1], [x1, y1, z0]); // top
    if (!(skip & 1)) q([x0, y0, z1], [x0, y0, z0], [x1, y0, z0], [x1, y0, z1]); // bottom
  }

  /**
   * Lower body: octagonal cross-sections lofted along z.
   * sections: [z, halfWidth, yBottom, yTop] front to rear.
   */
  loft(sections: number[][], chamfer: number, paint: number, under: number): void {
    const ring = (s: number[]): number[][] => {
      const [z, w, yb, yt] = s;
      const c = Math.min(chamfer, w * 0.3, (yt - yb) * 0.3);
      return [
        [-w + c, yb, z], [w - c, yb, z], [w, yb + c, z], [w, yt - c, z],
        [w - c * 1.6, yt, z], [-w + c * 1.6, yt, z], [-w, yt - c, z], [-w, yb + c, z],
      ];
    };
    const rings = sections.map(ring);
    for (let k = 0; k + 1 < rings.length; k++) {
      const A = rings[k], B = rings[k + 1];
      for (let i = 0; i < 8; i++) {
        const j = (i + 1) % 8;
        // outward winding: A (front) → B (rear)
        const colr = i === 0 ? under : paint;
        const part = i === 0 ? PART.fixed : PART.paint;
        this.quad(A[i], A[j], B[j], B[i], colr, part, i === 0 ? 0.9 : 0.38, i === 0 ? 0 : 0.25);
      }
    }
    // end caps
    const capF = rings[0], capR = rings[rings.length - 1];
    for (let i = 1; i < 7; i++) {
      this.tri(capF[0][0], capF[0][1], capF[0][2], capF[i + 1][0], capF[i + 1][1], capF[i + 1][2], capF[i][0], capF[i][1], capF[i][2], paint, PART.paint, 0.38, 0.25);
      this.tri(capR[0][0], capR[0][1], capR[0][2], capR[i][0], capR[i][1], capR[i][2], capR[i + 1][0], capR[i + 1][1], capR[i + 1][2], paint, PART.paint, 0.38, 0.25);
    }
  }

  /**
   * Greenhouse: bottom rectangle (±wb, yb, zf0..zr0), top rectangle (±wt, yt, zf1..zr1).
   * Painted frame with glass panels inset (pillars come for free). `sideGlass` = fraction
   * of the side covered by windows from the front (vans: only the cab).
   */
  cabin(zf0: number, zf1: number, zr1: number, zr0: number, yb: number, yt: number, wb: number, wt: number, paint: number, sideGlass = 1, rearGlass = true): void {
    const P = (x: number, y: number, z: number) => [x, y, z];
    const FLb = P(-wb, yb, zf0), FRb = P(wb, yb, zf0), RLb = P(-wb, yb, zr0), RRb = P(wb, yb, zr0);
    const FLt = P(-wt, yt, zf1), FRt = P(wt, yt, zf1), RLt = P(-wt, yt, zr1), RRt = P(wt, yt, zr1);
    const paintQ = (a: number[], b: number[], c: number[], d: number[]) => this.quad(a, b, c, d, paint, PART.paint, 0.38, 0.25);
    paintQ(FLb, FLt, FRt, FRb); // windscreen frame
    paintQ(RRb, RRt, RLt, RLb); // rear
    paintQ(FRb, FRt, RRt, RRb); // right side
    paintQ(RLb, RLt, FLt, FLb); // left side
    paintQ(FLt, RLt, RRt, FRt); // roof
    const GLASS = 0x10161c;
    const glass = (a: number[], b: number[], c: number[], d: number[], inset: number, side: number) => {
      // shrink towards the centroid, push out along the face normal
      const cx = (a[0] + b[0] + c[0] + d[0]) / 4, cy = (a[1] + b[1] + c[1] + d[1]) / 4, cz = (a[2] + b[2] + c[2] + d[2]) / 4;
      const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
      const vx = d[0] - a[0], vy = d[1] - a[1], vz = d[2] - a[2];
      let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      const l = Math.hypot(nx, ny, nz) || 1;
      nx /= l; ny /= l; nz /= l;
      void side;
      const f = (p: number[]) => [cx + (p[0] - cx) * (1 - inset) + nx * 0.012, cy + (p[1] - cy) * (1 - inset) + ny * 0.012, cz + (p[2] - cz) * (1 - inset) + nz * 0.012];
      this.quad(f(a), f(b), f(c), f(d), GLASS, PART.fixed, 0.05, 0.3);
    };
    glass(FLb, FLt, FRt, FRb, 0.08, 0);
    if (rearGlass) glass(RRb, RRt, RLt, RLb, 0.12, 0);
    // side windows: split into front / rear panes at the B pillar
    const lerp = (p: number[], q: number[], t: number) => [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t, p[2] + (q[2] - p[2]) * t];
    const sides: [number[], number[], number[], number[]][] = [
      [FRb, FRt, RRt, RRb],
      [RLb, RLt, FLt, FLb],
    ];
    for (let k = 0; k < 2; k++) {
      const [a, b, c, d] = sides[k];
      // a,b = front bottom/top (right side) or rear (left side)
      const front = k === 0;
      const g = Math.min(1, sideGlass);
      const split = sideGlass >= 1 ? 0.5 : g;
      const t0 = 0, t1 = split, t2 = sideGlass >= 1 ? 1 : g;
      const pane = (s0: number, s1: number) => {
        const A = front ? s0 : 1 - s1, B = front ? s1 : 1 - s0;
        const bl = lerp(a, d, A), tl = lerp(b, c, A), tr = lerp(b, c, B), br = lerp(a, d, B);
        glass(bl, tl, tr, br, 0.1, 1);
      };
      pane(t0, t1);
      if (sideGlass >= 1) pane(t1, t2);
    }
  }

  /** Wheel: cylinder along X at (x, r, z); `side` = +1 right (outer face +x), -1 left. */
  wheel(x: number, z: number, r: number, w: number, side: number, seg = 12): void {
    const TYRE = 0x161616, RIM = 0x8a8d90;
    const xo = x + (side * w) / 2, xi = x - (side * w) / 2;
    for (let i = 0; i < seg; i++) {
      const a0 = (i / seg) * Math.PI * 2, a1 = ((i + 1) / seg) * Math.PI * 2;
      const y0 = r + Math.cos(a0) * r, z0 = z + Math.sin(a0) * r;
      const y1 = r + Math.cos(a1) * r, z1 = z + Math.sin(a1) * r;
      // tread (outward normal = radial)
      if (side < 0) this.quad([xi, y0, z0], [xo, y0, z0], [xo, y1, z1], [xi, y1, z1], TYRE, PART.fixed, 0.9);
      else this.quad([xo, y0, z0], [xi, y0, z0], [xi, y1, z1], [xo, y1, z1], TYRE, PART.fixed, 0.9);
      // outer face: tyre ring + rim disc
      const rr = r * 0.62;
      const yr0 = r + Math.cos(a0) * rr, zr0 = z + Math.sin(a0) * rr;
      const yr1 = r + Math.cos(a1) * rr, zr1 = z + Math.sin(a1) * rr;
      if (side < 0) {
        this.quad([xo, y0, z0], [xo, yr0, zr0], [xo, yr1, zr1], [xo, y1, z1], TYRE, PART.fixed, 0.9);
        this.tri(xo + side * 0.01, r, z, xo, yr1, zr1, xo, yr0, zr0, RIM, PART.fixed, 0.35, 0.7);
      } else {
        this.quad([xo, y1, z1], [xo, yr1, zr1], [xo, yr0, zr0], [xo, y0, z0], TYRE, PART.fixed, 0.9);
        this.tri(xo + side * 0.01, r, z, xo, yr0, zr0, xo, yr1, zr1, RIM, PART.fixed, 0.35, 0.7);
      }
    }
  }

  build(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    g.setAttribute('aMat', new THREE.Float32BufferAttribute(this.mat, 3));
    g.computeBoundingSphere();
    return g;
  }
}

const TRIM = 0x1c1d1f;
const UNDER = 0x101010;
const HEAD = 0xe8ecef;
const TAIL = 0x6a0b0b;
const AMBER = 0xb8741c;
const PLATE = 0xe6e6e0;

interface CarParams {
  name: string;
  L: number;
  W: number;
  /** belt line (top of the lower body) */
  belt: number;
  roof: number;
  clearance: number;
  wb: number;
  r: number;
  /** cabin stations as fractions of L from the front: windscreen base, roof front, roof rear, rear glass base */
  ws: number;
  rf: number;
  rr: number;
  rb: number;
  /** hood height drop at the nose */
  nose: number;
  sideGlass?: number;
  weight: number;
  accel?: number;
  speed?: number;
  palette?: 'car' | 'van' | 'truck';
}

function carStyle(p: CarParams): BodyStyle {
  const b = new Builder();
  const { L, W, belt, roof, clearance: cl, wb, r } = p;
  const hw = W / 2;
  const zF = -L / 2, zR = L / 2;
  const Z = (u: number) => zF + u * L;
  const PAINT = 0xffffff;
  // lower body
  b.loft(
    [
      [Z(0), hw * 0.86, cl + 0.12, belt - p.nose],
      [Z(0.035), hw * 0.97, cl + 0.02, belt - p.nose * 0.55],
      [Z(0.13), hw, cl, belt - p.nose * 0.12],
      [Z(0.5), hw, cl, belt],
      [Z(0.88), hw, cl, belt],
      [Z(0.975), hw * 0.97, cl + 0.03, belt - 0.03],
      [Z(1), hw * 0.9, cl + 0.1, belt - 0.1],
    ],
    0.09,
    PAINT,
    UNDER,
  );
  // greenhouse
  b.cabin(Z(p.ws), Z(p.rf), Z(p.rr), Z(p.rb), belt - 0.005, roof, hw * 0.9, hw * 0.76, PAINT, p.sideGlass ?? 1, true);
  // bumpers, grille, plates
  const yBump = cl + 0.2;
  b.box(0, yBump, zF + 0.03, W * 0.9, 0.2, 0.12, TRIM, PART.fixed, 0.7, 0, 1);
  b.box(0, yBump, zR - 0.03, W * 0.9, 0.2, 0.12, TRIM, PART.fixed, 0.7, 0, 1);
  const yLamp = belt - p.nose - 0.05 > cl + 0.3 ? belt - p.nose * 0.6 - 0.1 : cl + 0.35;
  b.box(0, (yBump + yLamp) / 2 + 0.02, zF - 0.005, W * 0.34, 0.14, 0.02, 0x0b0c0d, PART.fixed, 0.6, 0.2, 1);
  b.box(0, yBump + 0.02, zF - 0.035, 0.52, 0.11, 0.02, PLATE, PART.fixed, 0.6, 0, 1);
  b.box(0, yBump + 0.16, zR + 0.002, 0.52, 0.11, 0.02, PLATE, PART.fixed, 0.6, 0, 1);
  // lamps (front corners / rear corners)
  const xl = hw * 0.86 - 0.17;
  for (const s of [-1, 1]) {
    b.box(s * xl, yLamp, zF + 0.012, 0.34, 0.12, 0.05, HEAD, PART.head, 0.1, 0.4, 1);
    b.box(s * (hw * 0.86 - 0.04), yLamp, zF + 0.02, 0.07, 0.1, 0.05, AMBER, s < 0 ? PART.indL : PART.indR, 0.2, 0, 1);
    const yt = belt - 0.12;
    b.box(s * (hw * 0.9 - 0.2), yt, zR - 0.005, 0.3, 0.14, 0.05, TAIL, PART.tail, 0.2, 0, 1);
    b.box(s * (hw * 0.9 - 0.04), yt, zR - 0.005, 0.07, 0.14, 0.05, AMBER, s < 0 ? PART.indL : PART.indR, 0.2, 0, 1);
    // mirrors
    b.box(s * (hw + 0.07), belt + 0.08, Z(p.ws) + 0.12, 0.14, 0.1, 0.14, 0xffffff, PART.paint, 0.4, 0.2, 1);
  }
  // wheels + dark arches
  const zFa = zF + (L - wb) * 0.52;
  const zRa = zFa + wb;
  const ww = 0.2;
  for (const s of [-1, 1])
    for (const z of [zFa, zRa]) {
      b.wheel(s * (hw - ww / 2 - 0.01), z, r, ww, s);
      // arch: dark panel just outside the body side
      const x = s * (hw + 0.004);
      const y0 = cl, y1 = Math.min(belt - 0.06, r * 2 + 0.06);
      const z0 = z - r * 1.12, z1 = z + r * 1.12;
      if (s > 0) b.quad([x, y0, z0], [x, y1, z0], [x, y1, z1], [x, y0, z1], 0x0d0d0d, PART.fixed, 0.9);
      else b.quad([x, y0, z1], [x, y1, z1], [x, y1, z0], [x, y0, z0], 0x0d0d0d, PART.fixed, 0.9);
    }
  return {
    name: p.name,
    geometry: b.build(),
    length: L,
    width: W,
    height: roof,
    wheelbase: wb,
    weight: p.weight,
    accel: p.accel ?? 1,
    speed: p.speed ?? 1,
    axleF: zFa,
    axleR: zRa,
    palette: p.palette ?? 'car',
  };
}

function truckStyle(): BodyStyle {
  const b = new Builder();
  const L = 7.4, W = 2.3, hw = W / 2, cl = 0.45, r = 0.45, wb = 4.2;
  const zF = -L / 2, zR = L / 2;
  const cabL = 1.9;
  const PAINT = 0xffffff;
  // chassis
  b.box(0, cl + 0.25, 0, W * 0.8, 0.3, L * 0.96, UNDER, PART.fixed, 0.9, 0, 1);
  // cab (painted) with windscreen
  b.loft(
    [
      [zF, hw * 0.95, cl + 0.1, 1.55],
      [zF + 0.1, hw, cl, 1.6],
      [zF + cabL, hw, cl, 1.6],
    ],
    0.1,
    PAINT,
    UNDER,
  );
  b.cabin(zF + 0.12, zF + 0.32, zF + cabL - 0.05, zF + cabL, 1.6, 2.65, hw * 0.98, hw * 0.92, PAINT, 0.75, false);
  // cargo box (white / light grey: fixed colour so the cab carries the paint)
  b.box(0, (cl + 0.45 + 3.2) / 2, zF + cabL + 0.15 + (L - cabL - 0.15) / 2, W, 3.2 - cl - 0.45, L - cabL - 0.15, 0xdedfdc, PART.fixed, 0.7, 0, 0);
  // bumper, lamps
  b.box(0, cl + 0.22, zF - 0.02, W * 0.96, 0.3, 0.14, TRIM, PART.fixed, 0.7, 0, 1);
  for (const s of [-1, 1]) {
    b.box(s * (hw - 0.3), cl + 0.55, zF - 0.005, 0.36, 0.16, 0.05, HEAD, PART.head, 0.1, 0.4, 1);
    b.box(s * (hw - 0.06), cl + 0.55, zF - 0.005, 0.08, 0.14, 0.05, AMBER, s < 0 ? PART.indL : PART.indR, 0.2, 0, 1);
    b.box(s * (hw - 0.3), cl + 0.55, zR + 0.02, 0.3, 0.16, 0.05, TAIL, PART.tail, 0.2, 0, 1);
    b.box(s * (hw - 0.06), cl + 0.55, zR + 0.02, 0.08, 0.16, 0.05, AMBER, s < 0 ? PART.indL : PART.indR, 0.2, 0, 1);
    b.box(s * (hw + 0.12), 2.0, zF + 0.4, 0.06, 0.4, 0.2, TRIM, PART.fixed, 0.6, 0, 1);
  }
  const zFa = zF + 1.2, zRa = zFa + wb;
  for (const s of [-1, 1]) for (const z of [zFa, zRa]) b.wheel(s * (hw - 0.17), z, r, 0.3, s);
  return {
    name: 'truck', geometry: b.build(), length: L, width: W, height: 3.2, wheelbase: wb, weight: 0.05,
    accel: 0.6, speed: 0.85, axleF: zFa, axleR: zRa, palette: 'truck',
  };
}

/** Build all body styles (call once; geometries are shared by all instances). */
export function buildStyles(): BodyStyle[] {
  return [
    carStyle({ name: 'hatchback', L: 4.05, W: 1.76, belt: 0.92, roof: 1.47, clearance: 0.16, wb: 2.55, r: 0.31, ws: 0.3, rf: 0.48, rr: 0.88, rb: 0.97, nose: 0.14, weight: 0.36 }),
    carStyle({ name: 'estate', L: 4.65, W: 1.82, belt: 0.9, roof: 1.47, clearance: 0.16, wb: 2.75, r: 0.32, ws: 0.31, rf: 0.47, rr: 0.92, rb: 0.975, nose: 0.15, weight: 0.3 }),
    carStyle({ name: 'suv', L: 4.5, W: 1.86, belt: 1.05, roof: 1.68, clearance: 0.22, wb: 2.68, r: 0.36, ws: 0.28, rf: 0.43, rr: 0.92, rb: 0.975, nose: 0.12, weight: 0.24 }),
    carStyle({ name: 'van', L: 5.3, W: 2.0, belt: 1.12, roof: 2.35, clearance: 0.2, wb: 3.3, r: 0.35, ws: 0.02, rf: 0.17, rr: 0.995, rb: 1.0, nose: 0.2, sideGlass: 0.22, weight: 0.08, accel: 0.8, speed: 0.95, palette: 'van' }),
    truckStyle(),
  ];
}

/** Realistic paint colours (sRGB) with weights. */
const CAR_PAINT: [number, number][] = [
  [0xeeeeec, 0.2], [0x121315, 0.17], [0xa7abb0, 0.15], [0x55595f, 0.14], [0x1c2c50, 0.08], [0x8e1719, 0.06],
  [0x2d5a94, 0.05], [0x2c4636, 0.04], [0xb4a487, 0.03], [0x5a3c2b, 0.03], [0x7b8a96, 0.03], [0xc9a227, 0.01], [0xc4581c, 0.01],
];
const VAN_PAINT: [number, number][] = [[0xf2f2f0, 0.6], [0xa7abb0, 0.15], [0x1c2c50, 0.1], [0xd2b02b, 0.05], [0x8e1719, 0.1]];
const TRUCK_PAINT: [number, number][] = [[0xf2f2f0, 0.4], [0x1d3f8a, 0.2], [0xb51c1c, 0.2], [0x2f6b3a, 0.1], [0xe0b320, 0.1]];

/** Pick a paint colour (linear RGB written to out[0..2]). */
export function pickPaint(palette: BodyStyle['palette'], rnd: number, out: Float32Array, o: number): void {
  const list = palette === 'van' ? VAN_PAINT : palette === 'truck' ? TRUCK_PAINT : CAR_PAINT;
  let t = 0;
  for (const [, w] of list) t += w;
  let x = rnd * t;
  let hex = list[0][0];
  for (const [h, w] of list) {
    x -= w;
    if (x < 0) {
      hex = h;
      break;
    }
  }
  C.setHex(hex);
  out[o] = C.r;
  out[o + 1] = C.g;
  out[o + 2] = C.b;
}
