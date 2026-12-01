/**
 * Shared tree geometry (near LOD species meshes) and the near-LOD material.
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { TREE_UNIFORMS } from './lodState';
import { hash2 } from './util';

// ───────────────────────────── geometry ─────────────────────────────

let speciesGeo: THREE.BufferGeometry[] | null = null;
let treeMat: THREE.MeshStandardMaterial | null = null;

function colorize(g: THREE.BufferGeometry, fn: (y: number, x: number, z: number) => [number, number, number]): THREE.BufferGeometry {
  const ng = g.index ? g.toNonIndexed() : g;
  ng.deleteAttribute('uv');
  const p = ng.getAttribute('position');
  const c = new Float32Array(p.count * 3);
  for (let i = 0; i < p.count; i++) {
    const [r, gg, b] = fn(p.getY(i), p.getX(i), p.getZ(i));
    c[i * 3] = r;
    c[i * 3 + 1] = gg;
    c[i * 3 + 2] = b;
  }
  ng.setAttribute('color', new THREE.BufferAttribute(c, 3));
  return ng;
}

function jitter(g: THREE.BufferGeometry, amount: number, seed: number): THREE.BufferGeometry {
  // jitter shared positions consistently (geometry is indexed/merged by position first)
  const p = g.getAttribute('position');
  const map = new Map<string, [number, number, number]>();
  for (let i = 0; i < p.count; i++) {
    const key = `${p.getX(i).toFixed(4)},${p.getY(i).toFixed(4)},${p.getZ(i).toFixed(4)}`;
    let d = map.get(key);
    if (!d) {
      const h = hash2(i * 7 + seed, map.size, seed);
      const h2 = hash2(map.size, i + seed, seed + 1);
      const h3 = hash2(seed, map.size * 3 + 1, seed + 2);
      d = [(h - 0.5) * amount, (h2 - 0.5) * amount, (h3 - 0.5) * amount];
      map.set(key, d);
    }
    p.setXYZ(i, p.getX(i) + d[0], p.getY(i) + d[1], p.getZ(i) + d[2]);
  }
  return g;
}

export const TRUNK: [number, number, number] = [0.075, 0.055, 0.04];
/** sRGB foliage colours: conifer, broadleaf, poplar (shared with the mid/far LODs) */
export const FOLIAGE_HEX = [0x26422a, 0x3f5f28, 0x46672c];

function makeSpecies(): THREE.BufferGeometry[] {
  const lin = (hex: number) => new THREE.Color(hex);
  // conifer: unit height
  const cTrunk = new THREE.CylinderGeometry(0.022, 0.032, 0.3, 4, 1, true).translate(0, 0.15, 0);
  const cones = [
    new THREE.ConeGeometry(0.23, 0.5, 7, 1, true).translate(0, 0.12 + 0.25, 0),
    new THREE.ConeGeometry(0.175, 0.42, 6, 1, true).translate(0, 0.38 + 0.21, 0).rotateY(0.45),
    new THREE.ConeGeometry(0.115, 0.36, 5, 1, true).translate(0, 0.64 + 0.18, 0).rotateY(0.9),
  ];
  const needle = lin(FOLIAGE_HEX[0]);
  const conifer = mergeGeometries([
    colorize(cTrunk, () => TRUNK),
    ...cones.map((g) =>
      colorize(g, (y) => {
        const k = 0.55 + 0.55 * Math.min(1, y);
        return [needle.r * k, needle.g * k, needle.b * k];
      }),
    ),
  ])!;

  // broadleaf: unit height, two jittered blobs
  const bTrunk = new THREE.CylinderGeometry(0.025, 0.04, 0.5, 4, 1, true).translate(0, 0.25, 0);
  const leaf = lin(FOLIAGE_HEX[1]);
  const blob = (r: number, x: number, y: number, z: number, sy: number, seed: number) => {
    const g = new THREE.IcosahedronGeometry(r, 0);
    jitter(g, r * 0.35, seed);
    g.scale(1, sy, 1).translate(x, y, z);
    return colorize(g, (yy) => {
      const k = 0.55 + 0.6 * Math.min(1, Math.max(0, (yy - 0.3) / 0.7));
      return [leaf.r * k, leaf.g * k, leaf.b * k];
    });
  };
  const broadleaf = mergeGeometries([
    colorize(bTrunk, () => TRUNK),
    blob(0.32, 0.03, 0.62, 0, 0.82, 3),
    blob(0.24, -0.1, 0.8, 0.06, 0.9, 11),
  ])!;

  // poplar: narrow
  const pTrunk = new THREE.CylinderGeometry(0.018, 0.028, 0.3, 4, 1, true).translate(0, 0.15, 0);
  const pleaf = lin(FOLIAGE_HEX[2]);
  const pg = new THREE.IcosahedronGeometry(0.5, 0);
  jitter(pg, 0.12, 41);
  pg.scale(0.2, 0.78, 0.2).translate(0, 0.6, 0);
  const poplar = mergeGeometries([
    colorize(pTrunk, () => TRUNK),
    colorize(pg, (y) => {
      const k = 0.6 + 0.5 * Math.min(1, Math.max(0, (y - 0.2) / 0.8));
      return [pleaf.r * k, pleaf.g * k, pleaf.b * k];
    }),
  ])!;
  for (const g of [conifer, broadleaf, poplar]) {
    g.computeVertexNormals();
    g.computeBoundingSphere();
  }
  return [conifer, broadleaf, poplar];
}

export function getTreeGeometries(): THREE.BufferGeometry[] {
  if (!speciesGeo) speciesGeo = makeSpecies();
  return speciesGeo;
}

export function getTreeMaterial(): THREE.MeshStandardMaterial {
  if (!treeMat) {
    treeMat = new THREE.MeshStandardMaterial({ vertexColors: true, flatShading: true, roughness: 0.95, metalness: 0 });
    treeMat.name = 'trees';
    // near LOD: instances farther than uTreeLod.x collapse to a point (the mid LOD draws them)
    treeMat.onBeforeCompile = (sh) => {
      sh.uniforms.uTreeCam = TREE_UNIFORMS.uTreeCam;
      sh.uniforms.uTreeLod = TREE_UNIFORMS.uTreeLod;
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nuniform vec3 uTreeCam;\nuniform vec4 uTreeLod;')
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
#ifdef USE_INSTANCING
  vec3 tBase = (modelMatrix * vec4(instanceMatrix[3].xyz, 1.0)).xyz;
  if (distance(tBase, uTreeCam) > uTreeLod.x) transformed = vec3(0.0);
#endif`,
        );
    };
    treeMat.customProgramCacheKey = () => 'wd-trees-near-v1';
  }
  return treeMat;
}

export function disposeTreeShared(): void {
  speciesGeo?.forEach((g) => g.dispose());
  treeMat?.dispose();
  speciesGeo = null;
  treeMat = null;
}

