/**
 * Shared, mutable lighting state written by `Environment` every frame and read
 * (by reference, as shader uniforms) by scenery materials: water reflections,
 * night-lit windows. Materials share these exact uniform objects, so there is
 * nothing to wire up per chunk.
 */
import * as THREE from 'three';

export const SKY_UNIFORMS = {
  /** unit vector toward the sun (may point below the horizon at night) */
  uSunDir: { value: new THREE.Vector3(0.3, 0.8, -0.5).normalize() },
  /** linear-RGB colour × intensity of the direct light (sun or moon) */
  uSunColor: { value: new THREE.Color(3, 2.9, 2.7) },
  uSkyZenith: { value: new THREE.Color(0.15, 0.3, 0.6) },
  uSkyHorizon: { value: new THREE.Color(0.6, 0.7, 0.8) },
  /** 0 = full day … 1 = full night (window lights, stars) */
  uNight: { value: 0 },
  /** seconds, monotonically increasing (water ripples) */
  uTime: { value: 0 },
};
