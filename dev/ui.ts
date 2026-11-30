// UI harness: fake 3D scene + animated fake telemetry.
// URL params: ?state=start|loading|drive|pause|settings|controls|map|location
//   &speed=kmh &rpm= &gear=-1..6 &trans=manual|manual-autoclutch|automatic &ind=left|right|hazard
//   &hint=text &mobile=1 &static=1 (freeze animation) &stalled=1 &lights=1 &hand=1 &q=search-text
//   state=navigate (pause menu "Navigate to…" view)   &pin=1 (map: pre-select a point)
//   &limit=50 (speed limit in the display units) &speeding=1 &toasts=1 (instructor toasts burst)
//   &nav=turn|roundabout|fork|then|arrive|reroute|uturn|merge|exit (fake route + guidance card) &units=mph
import * as THREE from 'three';
import { DEFAULT_CAR, DEFAULT_START, SOURCES } from '../src/core/config';
import type { IndicatorState, TransmissionMode, VehicleTelemetry, WheelTelemetry } from '../src/core/types';
import { UI, loadSettings, type HudFrame } from '../src/ui';
import { GeoFrame } from '../src/core/geo';
import type { NavGuidance } from '../src/nav';
import { routeFromOsrm, type OsrmResponse } from '../src/nav/route';
import thunLocal from '../src/nav/fixtures/thun-local.json';

const P = new URLSearchParams(location.search);
const state = P.get('state') ?? 'drive';
const num = (k: string, d: number) => (P.has(k) ? Number(P.get(k)) : d);
const frozen = P.get('static') === '1';

// ───── fake scene (bright-ish to test HUD contrast) ─────
const cv = document.getElementById('scene') as HTMLCanvasElement;
function drawScene(t: number) {
  const w = (cv.width = innerWidth);
  const h = (cv.height = innerHeight);
  const c = cv.getContext('2d')!;
  const hz = h * 0.46;
  const sky = c.createLinearGradient(0, 0, 0, hz);
  sky.addColorStop(0, '#5f9fd8');
  sky.addColorStop(1, '#dbe9f3');
  c.fillStyle = sky;
  c.fillRect(0, 0, w, hz);
  c.fillStyle = '#e9eef2';
  c.beginPath();
  c.moveTo(0, hz);
  for (let x = 0; x <= w; x += 20) c.lineTo(x, hz - 60 - 50 * Math.sin(x * 0.008) - 30 * Math.sin(x * 0.021 + 1));
  c.lineTo(w, hz);
  c.fill();
  c.fillStyle = '#7d9a8a';
  c.beginPath();
  c.moveTo(0, hz);
  for (let x = 0; x <= w; x += 20) c.lineTo(x, hz - 18 - 14 * Math.sin(x * 0.013 + 2));
  c.lineTo(w, hz);
  c.fill();
  const g = c.createLinearGradient(0, hz, 0, h);
  g.addColorStop(0, '#9fb36f');
  g.addColorStop(1, '#5d7a3a');
  c.fillStyle = g;
  c.fillRect(0, hz, w, h - hz);
  c.fillStyle = '#6b6e72';
  c.beginPath();
  c.moveTo(w * 0.48, hz);
  c.lineTo(w * 0.52, hz);
  c.lineTo(w * 0.95, h);
  c.lineTo(w * 0.05, h);
  c.fill();
  c.strokeStyle = '#f4f4f4';
  for (let i = 0; i < 14; i++) {
    const a = ((i + (t * 2) % 1) / 14) ** 2;
    const b = ((i + 0.5 + (t * 2) % 1) / 14) ** 2;
    c.lineWidth = 1 + a * 10;
    c.beginPath();
    c.moveTo(w / 2, hz + a * (h - hz));
    c.lineTo(w / 2, hz + b * (h - hz));
    c.stroke();
  }
  // a few bright "buildings" to stress contrast
  c.fillStyle = '#f2efe8';
  c.fillRect(w * 0.03, hz - 90, w * 0.12, 140);
  c.fillRect(w * 0.82, hz - 70, w * 0.15, 120);
}

// ───── fake telemetry ─────
const wheel = (): WheelTelemetry => ({ position: new THREE.Vector3(), spin: 0, steer: 0, compression: 0.5, onGround: true, surface: 0 as never, slipRatio: 0, slipAngle: 0, skid: 0 });
const tel: VehicleTelemetry = {
  spec: DEFAULT_CAR,
  position: new THREE.Vector3(),
  quaternion: new THREE.Quaternion(),
  velocity: new THREE.Vector3(),
  angularVelocity: new THREE.Vector3(),
  speed: 0,
  accelLong: 0,
  accelLat: 0,
  rpm: 850,
  gear: 0,
  engineRunning: true,
  stalled: P.get('stalled') === '1',
  engineLoad: 0,
  transmission: (P.get('trans') as TransmissionMode) ?? 'manual',
  throttle: 0,
  brake: 0,
  clutch: 0,
  handbrake: P.get('hand') === '1' ? 1 : 0,
  steer: 0,
  indicators: (P.get('ind') as IndicatorState) ?? 'off',
  indicatorLit: false,
  headlights: P.get('lights') === '1',
  brakeLights: false,
  reverseLights: false,
  horn: false,
  wheels: [wheel(), wheel(), wheel(), wheel()],
  odometer: 0,
  impact: 0,
};
if (tel.stalled) tel.engineRunning = false;

const settings = loadSettings();
if (P.get('units') === 'mph' || P.get('units') === 'kmh') settings.units = P.get('units') as 'kmh' | 'mph';
const root = document.getElementById('ui')!;
const ui = new UI(root, settings, {
  onStart: (p) => {
    console.log('onStart', JSON.stringify(p));
    fakeLoad(p.lat, p.lon);
  },
  onTeleport: (p) => {
    console.log('onTeleport', JSON.stringify(p));
    fakeLoad(p.lat, p.lon);
  },
  onSettingsChange: (s, k) => {
    console.log('onSettingsChange', k, JSON.stringify(s[k]));
    tel.transmission = s.transmission;
  },
  onPauseChange: (p) => console.log('onPauseChange', p),
  onResetCar: () => console.log('onResetCar'),
  onNavigate: (p) => {
    console.log('onNavigate', JSON.stringify(p));
    if (p) startFakeNav('turn', p.name);
    else {
      ui.setRoute(null, null);
      ui.setGuidance(null);
    }
  },
});
if (P.get('mobile') === '1') root.classList.add('wd-touch');
ui.setAttribution(
  [SOURCES.vector.attribution, SOURCES.elevation.attribution, SOURCES.imagery.swissimage.attribution].join(' · '),
);
(window as unknown as { ui: UI }).ui = ui;

let lat = DEFAULT_START.lat;
let lon = DEFAULT_START.lon;
let heading = 35;
let driving = false;

function fakeLoad(la: number, lo: number) {
  lat = la;
  lon = lo;
  let p = 0;
  const labels = ['Loading terrain…', 'Loading roads…', 'Placing buildings…', 'Planting trees…'];
  ui.showHud(false);
  const iv = setInterval(() => {
    p += 0.08;
    ui.showLoading(Math.min(1, p), labels[Math.min(3, Math.floor(p * 4))]);
    if (p >= 1.05) {
      clearInterval(iv);
      ui.hideLoading();
      ui.showHud(true);
      driving = true;
      ui.toast('Welcome — press W to drive, Shift = clutch');
    }
  }, 120);
}

// ───── initial state ─────
const start = { ...DEFAULT_START };
const enterDrive = () => {
  ui.showHud(true);
  driving = true;
};
switch (state) {
  case 'start':
    ui.showStartMenu(start);
    if (P.get('q')) {
      const inp = document.querySelector<HTMLInputElement>('.wd-start .wd-search-input')!;
      inp.value = P.get('q')!;
      inp.form!.requestSubmit();
    }
    break;
  case 'loading':
    ui.showStartMenu(start);
    ui.showHud(false);
    ui.showLoading(0.42, 'Loading terrain…');
    document.querySelector<HTMLElement>('.wd-start')!.hidden = true;
    break;
  case 'pause':
  case 'settings':
  case 'controls':
  case 'location':
    enterDrive();
    ui.setPaused(true);
    if (state !== 'pause') {
      document.querySelector<HTMLButtonElement>(`.wd-view-main .wd-menu-item[data-item="${state}"]`)!.click();
      if (state === 'location' && P.get('q')) {
        setTimeout(() => {
          const inp = document.querySelector<HTMLInputElement>('.wd-view-loc .wd-search-input')!;
          inp.value = P.get('q')!;
          inp.form!.requestSubmit();
        }, 100);
      }
    }
    break;
  case 'map':
    enterDrive();
    break;
  case 'navigate':
    enterDrive();
    break;
  default:
    enterDrive();
}

let t = 0;
let last = performance.now();
let blinkT = 0;
const hint = P.get('hint') ?? '';
const frame: HudFrame = { tel, lat, lon, headingDeg: heading, roadName: 'Bahnhofstrasse', placeName: 'Thun', fps: 60, hint };
if (P.has('limit')) frame.speedLimit = num('limit', 0) / (settings.units === 'mph' ? 2.236936 : 3.6);
frame.speeding = P.get('speeding') === '1';
// window.setLimit(kmhOrMph, speeding) for manual checks of the pop animation
(window as unknown as { setLimit: (v: number, sp?: boolean) => void }).setLimit = (v, sp = false) => {
  frame.speedLimit = v / (settings.units === 'mph' ? 2.236936 : 3.6);
  frame.speeding = sp;
};
if (P.get('toasts') === '1')
  setTimeout(() => {
    ui.toast('Red light — you must stop before the stop line', 9000, 'warn');
    setTimeout(() => ui.toast('You did not stop at the stop sign', 9000, 'warn'), 150);
    setTimeout(() => ui.toast('Route to Spiez: 12 km · 14 min', 9000), 300);
    setTimeout(() => ui.toast('You did not stop at the stop sign', 9000, 'warn'), 450);
  }, 200);

function step(now: number) {
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  if (!frozen) t += dt;
  drawScene(t);
  if (driving && !ui.paused) {
    const spdKmh = P.has('speed') ? num('speed', 0) : 45 + 35 * Math.sin(t * 0.35);
    tel.speed = spdKmh / 3.6;
    const g = P.has('gear') ? num('gear', 3) : spdKmh < 15 ? 1 : spdKmh < 30 ? 2 : spdKmh < 50 ? 3 : spdKmh < 70 ? 4 : 5;
    tel.gear = g;
    const ratio = g > 0 ? DEFAULT_CAR.gearRatios[g - 1] : DEFAULT_CAR.reverseRatio;
    tel.rpm = P.has('rpm') ? num('rpm', 2500) : Math.max(850, (tel.speed / (2 * Math.PI * DEFAULT_CAR.wheelRadius)) * ratio * DEFAULT_CAR.finalDrive * 60);
    if (tel.stalled) tel.rpm = 0;
    tel.throttle = frozen ? 0.55 : Math.max(0, Math.cos(t * 0.35)) * 0.9;
    tel.brake = frozen ? 0 : Math.max(0, -Math.cos(t * 0.35)) * 0.6;
    tel.clutch = frozen ? 0.3 : Math.max(0, Math.sin(t * 2.3) - 0.6) * 2.5;
    tel.steer = frozen ? 0.25 : Math.sin(t * 0.6) * 0.5;
    tel.brakeLights = tel.brake > 0.05;
    blinkT += dt;
    tel.indicatorLit = frozen ? true : blinkT % 0.8 < 0.4;
    const parked = !!P.get('nav') || P.get('nav') === '';
    if (!parked) heading = (heading + tel.steer * dt * 12 + 360) % 360;
    const d = parked ? 0 : tel.speed * dt;
    lat += (Math.cos((heading * Math.PI) / 180) * d) / 111320;
    lon += (Math.sin((heading * Math.PI) / 180) * d) / (111320 * Math.cos((lat * Math.PI) / 180));
    frame.lat = lat;
    frame.lon = lon;
    frame.headingDeg = heading;
    frame.fps = 1 / Math.max(dt, 1e-3);
    ui.update(frame, dt);
  }
  requestAnimationFrame(step);
}
requestAnimationFrame(step);

if (state === 'map')
  setTimeout(() => {
    ui.toggleBigMap(true);
    if (P.get('pin') === '1') {
      // pan a little north-east with the keyboard and pick the centre (Enter)
      const c = document.querySelector<HTMLCanvasElement>('.wd-big .wd-map-canvas')!;
      for (const key of ['ArrowUp', 'ArrowUp', 'ArrowRight', 'ArrowRight', 'ArrowRight', 'Enter']) c.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
    }
    if (P.get('fit') === '1') document.querySelector<HTMLButtonElement>('.wd-big-foot [title="Show the whole route"]')?.click();
  }, 300);
if (state === 'navigate') setTimeout(() => ui.openNavigate(), 100);

// ───── fake navigation (route from a recorded OSRM response) ─────
function startFakeNav(kind: string, destName = 'Ziegeleistrasse, Thun') {
  const frame = new GeoFrame(DEFAULT_START.lat, DEFAULT_START.lon);
  const route = routeFromOsrm(thunLocal as unknown as OsrmResponse, frame);
  // car 600 m along the route
  const along = 600;
  let i = 0;
  while (i < route.length - 2 && route.cum[i + 1] < along) i++;
  const t = (along - route.cum[i]) / Math.max(1e-6, route.cum[i + 1] - route.cum[i]);
  lat = route.ll[2 * i] + (route.ll[2 * i + 2] - route.ll[2 * i]) * t;
  lon = route.ll[2 * i + 1] + (route.ll[2 * i + 3] - route.ll[2 * i + 1]) * t;
  heading = (Math.atan2(route.x[i + 1] - route.x[i], -(route.z[i + 1] - route.z[i])) * 180) / Math.PI;
  frame0.lat = lat;
  frame0.lon = lon;
  frame0.headingDeg = heading;
  const last = route.ll.length / 2 - 1;
  ui.setRoute(route.latLonList(), { lat: route.ll[2 * last], lon: route.ll[2 * last + 1], name: destName });
  const g: NavGuidance = {
    maneuver: 'turn',
    modifier: 'left',
    exit: 0,
    distance: 180,
    street: 'Seestrasse',
    text: 'Turn left onto Seestrasse',
    remainingDistance: route.distance - along,
    remainingTime: route.remainingTime(along, route.stepAt(along)),
    destination: destName,
    rerouting: false,
    arrived: false,
    drivingSide: 'right',
    progressIndex: i + t,
    thenManeuver: '',
    thenModifier: '',
  };
  const set = (o: Partial<NavGuidance>) => Object.assign(g, o);
  switch (kind) {
    case 'roundabout':
      set({ maneuver: 'roundabout', modifier: 'slight right', exit: 2, distance: 320, street: 'Burgstrasse (6)', text: 'At the roundabout, take the 2nd exit onto Burgstrasse (6)' });
      break;
    case 'fork':
      set({ maneuver: 'fork', modifier: 'slight left', distance: 1240, street: 'towards Bern, Kiesen', text: 'Keep left at the fork towards Bern, Kiesen' });
      break;
    case 'then':
      set({ maneuver: 'turn', modifier: 'right', distance: 60, street: 'Bahnhofstrasse', text: 'Turn right onto Bahnhofstrasse', thenManeuver: 'turn', thenModifier: 'sharp left' });
      break;
    case 'uturn':
      set({ maneuver: 'turn', modifier: 'uturn', distance: 25, street: 'Frutigenstrasse', text: 'Make a U-turn onto Frutigenstrasse' });
      break;
    case 'merge':
      set({ maneuver: 'merge', modifier: 'slight left', distance: 450, street: 'A6', text: 'Merge left onto A6' });
      break;
    case 'exit':
      set({ maneuver: 'off ramp', modifier: 'slight right', distance: 800, street: 'towards Spiez, Faulensee', text: 'Take the exit towards Spiez, Faulensee' });
      break;
    case 'arrive':
      set({ maneuver: 'arrive', modifier: '', distance: 0, street: destName, text: `You have arrived at ${destName}`, arrived: true, remainingDistance: 0, remainingTime: 0 });
      break;
    case 'reroute':
      set({ rerouting: true });
      break;
  }
  ui.setGuidance(g);
  (window as unknown as { navGuidance: NavGuidance }).navGuidance = g;
}
const frame0 = frame;
if (P.get('nav')) startFakeNav(P.get('nav')!);
// give tiles a moment to load before screenshots
setTimeout(() => ((window as unknown as { __ready: boolean }).__ready = true), state === 'start' || state === 'map' || state === 'location' || state === 'drive' ? 2500 : 600);
