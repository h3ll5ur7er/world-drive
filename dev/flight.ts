/**
 * Aircraft harness: flat world with a runway (synthetic ground from src/flight/testkit), a few
 * hangars for scale, sky and sun; flies with keyboard / gamepad / touch.
 *
 * URL params:
 *   type=piston-twin|turboprop|bizjet     aircraft type (default turboprop)
 *   state=parked|runway|climb|bank|approach|cruise|crash   initial state (default runway)
 *   cam=chase|cockpit|flyby               camera mode while piloted
 *   orbit=az,el,dist                      fixed external view (degrees, metres), not piloted camera
 *   gear=0|1  flaps=0..3  elev=metres     configuration / field elevation
 *   touch=1                               show the touch layout
 *   ff=seconds                            fast-forward before the first frame
 *   lineup=1                              all types side by side (shop preview, buildAircraftVisual)
 *   noassist=1                            all assists off
 */
import * as THREE from 'three';
import { Aircraft, AIRCRAFT, aircraftById, buildAircraftVisual, type FlightCameraMode } from '../src/flight';
import { syntheticWorld } from '../src/flight/testkit';

const P = new URLSearchParams(location.search);
const num = (k: string, d: number) => (P.has(k) ? Number(P.get(k)) : d);
const elev = num('elev', 0);
const ground = syntheticWorld({ elevation: elev, runwayHalfLength: 1500, runwayHalfWidth: 22, rough: 0.05 });

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.setSize(innerWidth, innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
document.body.appendChild(renderer.domElement);
const scene = new THREE.Scene();
const sky = new THREE.Color(0x9cc3e4);
scene.background = sky;
scene.fog = new THREE.Fog(sky, 2000, 14000);
const camera = new THREE.PerspectiveCamera(65, innerWidth / innerHeight, 0.5, 200000);
scene.add(new THREE.HemisphereLight(0xdfefff, 0x55603a, 1.3));
const sun = new THREE.DirectionalLight(0xfff2dd, 2.4);
sun.position.set(-40, 80, 30);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
const sc = sun.shadow.camera;
sc.left = sc.bottom = -25;
sc.right = sc.top = 25;
sc.near = 1;
sc.far = 300;
scene.add(sun, sun.target);
addEventListener('resize', () => {
  renderer.setSize(innerWidth, innerHeight);
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
});

// ── ground: grass with a grid, runway with markings ──
function groundTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = c.height = 512;
  const g = c.getContext('2d')!;
  g.fillStyle = '#6f8f4a';
  g.fillRect(0, 0, 512, 512);
  for (let i = 0; i < 2500; i++) {
    g.fillStyle = `rgba(${40 + Math.random() * 60},${80 + Math.random() * 60},${30 + Math.random() * 30},0.35)`;
    g.fillRect(Math.random() * 512, Math.random() * 512, 3, 3);
  }
  g.strokeStyle = 'rgba(255,255,255,0.12)';
  g.lineWidth = 2;
  g.strokeRect(0, 0, 512, 512);
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(400, 400);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 8;
  return t;
}
const grass = new THREE.Mesh(new THREE.PlaneGeometry(20000, 20000).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ map: groundTexture(), roughness: 1 }));
grass.position.y = elev - 0.12;
grass.receiveShadow = true;
scene.add(grass);
function runwayTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 4096;
  const g = c.getContext('2d')!;
  g.fillStyle = '#3b3d40';
  g.fillRect(0, 0, 256, 4096);
  for (let i = 0; i < 6000; i++) {
    g.fillStyle = `rgba(${Math.random() < 0.5 ? 0 : 255},${Math.random() < 0.5 ? 0 : 255},255,0.05)`;
    g.fillRect(Math.random() * 256, Math.random() * 4096, 2, 2);
  }
  g.fillStyle = '#e8e8e8';
  g.fillRect(6, 0, 4, 4096);
  g.fillRect(246, 0, 4, 4096);
  for (let y = 120; y < 4096 - 120; y += 80) g.fillRect(126, y, 4, 40);
  for (const y0 of [10, 4096 - 70]) for (let x = 20; x < 236; x += 20) if (Math.abs(x - 128) > 14) g.fillRect(x, y0, 10, 60);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 8;
  return t;
}
const rwy = new THREE.Mesh(new THREE.PlaneGeometry(44, 3000).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ map: runwayTexture(), roughness: 0.9 }));
rwy.position.y = elev + 0.03;
rwy.receiveShadow = true;
scene.add(rwy);
// hangars / boxes for scale
const boxMat = new THREE.MeshStandardMaterial({ color: 0xb8bcc2, roughness: 0.7 });
for (let i = 0; i < 6; i++) {
  const b = new THREE.Mesh(new THREE.BoxGeometry(30, 12, 24), boxMat);
  b.position.set(-90 - (i % 2) * 40, elev + 6, 1300 - i * 60);
  b.castShadow = b.receiveShadow = true;
  scene.add(b);
}
for (let i = 0; i < 40; i++) {
  const b = new THREE.Mesh(new THREE.BoxGeometry(6, 6, 6), new THREE.MeshStandardMaterial({ color: new THREE.Color().setHSL(Math.random(), 0.4, 0.5) }));
  b.position.set((i % 2 ? 1 : -1) * (60 + (i % 7) * 25), elev + 3, 1400 - i * 70);
  b.castShadow = true;
  scene.add(b);
}

// ── aircraft ──
const hud = document.getElementById('hud')!;
const overlay = document.getElementById('overlay')!;
const lineup = P.get('lineup') === '1';
let plane: Aircraft | null = null;
let orbit: number[] | null = P.has('orbit') ? P.get('orbit')!.split(',').map(Number) : null;
if (lineup) {
  AIRCRAFT.forEach((s, i) => {
    const g = buildAircraftVisual(s);
    g.position.set((i - 1) * 24, elev + s.gear.height - 0.08, 1300);
    g.rotation.y = Math.PI * 0.82;
    g.traverse((o) => (o.castShadow = (o as THREE.Mesh).isMesh));
    scene.add(g);
  });
  camera.position.set(14, elev + 9, 1338);
  camera.lookAt(0, elev + 1.5, 1300);
  sun.target.position.set(0, elev, 1300);
  sun.position.set(-40, elev + 80, 1330);
} else {
  const spec = aircraftById(P.get('type') ?? 'turboprop') ?? AIRCRAFT[1];
  plane = new Aircraft({ scene, ground, camera, overlay }, spec);
  if (P.get('noassist') === '1') {
    const a = plane.assists;
    a.attitudeHold = a.coordination = a.stallProtection = a.overspeedProtection = false;
  }
  const state = P.get('state') ?? 'runway';
  const vs = plane.stallSpeed;
  switch (state) {
    case 'parked':
      plane.placeOnGround(-40, 1250, Math.PI / 2);
      break;
    case 'climb':
      plane.placeInAir(0, elev + 400, 600, 0, vs * 2);
      plane.setAutopilot({ altitude: elev + 3000, heading: 0, speed: vs * 2 });
      break;
    case 'bank':
      plane.placeInAir(0, elev + 600, 600, 0, spec.cruiseSpeed * 0.8);
      plane.model.quat.multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, -1), 0.5));
      plane.model.prevQuat.copy(plane.model.quat);
      plane.model.captureHolds();
      break;
    case 'approach':
      plane.placeInAir(0, elev + 90, 3200, 0, vs * 1.3, { gearDown: true, flaps: 3 });
      break;
    case 'cruise':
      plane.placeInAir(0, spec.cruiseAltitude, 0, 0.6, spec.cruiseSpeed);
      break;
    case 'crash':
      plane.placeInAir(0, elev + 40, 1000, 0, vs * 1.4, { gearDown: true, flaps: 2 });
      plane.model.vel.y = -12;
      break;
    default:
      plane.placeOnGround(0, 1440, 0);
  }
  if (P.has('gear')) {
    const down = P.get('gear') === '1';
    plane.model.gearLever = down;
    plane.model.gearPos = down ? 1 : 0;
  }
  if (P.has('flaps')) {
    plane.setFlaps(num('flaps', 0));
    plane.model.flapPos = plane.model.flapNotch / 3;
  }
  if (P.get('touch') === '1') plane.setTouchControls(true);
  plane.onExit = () => console.log('exit pressed');
  if (!orbit) plane.setPiloted(true);
  if (P.has('cam')) plane.setCameraMode(P.get('cam') as FlightCameraMode);
  const ff = num('ff', 0);
  for (let t = 0; t < ff; t += 1 / 60) plane.update(1 / 60);
}
(window as unknown as { __aircraft: Aircraft | null }).__aircraft = plane;

let last = performance.now();
let frames = 0;
let cost = 0;
function frame(now: number) {
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  if (plane) {
    const t0 = performance.now();
    plane.update(dt);
    cost = cost * 0.95 + (performance.now() - t0) * 0.05;
    const p = plane.group.position;
    if (orbit) {
      const [az, el, d] = orbit;
      const a = THREE.MathUtils.degToRad(az) + plane.telemetry.heading;
      const e = THREE.MathUtils.degToRad(el);
      camera.position.set(p.x - Math.sin(a) * Math.cos(e) * d, p.y + Math.sin(e) * d, p.z + Math.cos(a) * Math.cos(e) * d);
      camera.lookAt(p);
      camera.near = 0.3;
      camera.updateProjectionMatrix();
    }
    sun.position.set(p.x - 40, p.y + 80, p.z + 30);
    sun.target.position.copy(p);
    const t = plane.telemetry;
    const ap = plane.autopilot;
    hud.textContent =
      `${plane.spec.name}  cam ${plane.cameraMode}\n` +
      `IAS ${(t.airspeed * 3.6).toFixed(0)} km/h  GS ${(t.groundSpeed * 3.6).toFixed(0)}  alt ${t.altitude.toFixed(0)} m  agl ${t.agl.toFixed(1)}  vs ${t.verticalSpeed.toFixed(1)} m/s\n` +
      `hdg ${THREE.MathUtils.radToDeg(t.heading).toFixed(0)}  pitch ${THREE.MathUtils.radToDeg(t.pitch).toFixed(1)}  roll ${THREE.MathUtils.radToDeg(t.roll).toFixed(1)}  aoa ${THREE.MathUtils.radToDeg(t.aoa).toFixed(1)}  g ${t.g.toFixed(2)}\n` +
      `thr ${(t.throttle * 100).toFixed(0)}%  flaps ${plane.model.flapNotch}  gear ${t.gearDown ? 'DOWN' : 'UP'}  brakes ${t.wheelBrakes.toFixed(1)}  eng ${t.engineRunning ? 'RUN' : 'off'}\n` +
      `${t.onGround ? 'ON GROUND ' : ''}${t.stall ? 'STALL ' : ''}${t.crashed ? 'CRASHED (' + plane.model.crashCause + ') ' : ''}td ${t.touchdownRate.toFixed(2)}  AP ${ap ? 'ON' : 'off'}  ${cost.toFixed(3)} ms`;
  }
  renderer.render(scene, camera);
  if (++frames === 8) (window as unknown as { __ready: boolean }).__ready = true;
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
