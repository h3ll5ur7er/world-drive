// UI harness: fake 3D scene + animated fake telemetry.
// URL params: ?state=start|loading|drive|pause|settings|controls|map|location
//   &speed=kmh &rpm= &gear=-1..6 &trans=manual|manual-autoclutch|automatic &ind=left|right|hazard
//   &hint=text &mobile=1 &static=1 (freeze animation) &stalled=1 &lights=1 &hand=1 &q=search-text
//   state=navigate (pause menu "Navigate to…" view)   &pin=1 (map: pre-select a point)
//   &limit=50 (speed limit in the display units) &speeding=1 &toasts=1 (instructor toasts burst)
//   &taxi=off|cruising|pickup|ride|arrived  &mood=0..1  &say=text  &exam=intro|running|result[&fail=1]
//   &career=1 (profile with visited cities; state=career opens the panel)  &foot=1 (on foot + "F — get in" prompt)
//   &nav=turn|roundabout|fork|then|arrive|reroute|uturn|merge|exit (fake route + guidance card) &units=mph
import * as THREE from 'three';
import { DEFAULT_CAR, DEFAULT_START, SOURCES } from '../src/core/config';
import type { IndicatorState, TransmissionMode, VehicleTelemetry, WheelTelemetry } from '../src/core/types';
import { UI, loadSettings, type HudFrame } from '../src/ui';
import { GeoFrame } from '../src/core/geo';
import type { NavGuidance } from '../src/nav';
import { routeFromOsrm, type OsrmResponse } from '../src/nav/route';
import thunLocal from '../src/nav/fixtures/thun-local.json';
import type { CareerProfile, ExamHudState, ExamResult, TaxiHudState } from '../src/taxi/types';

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
  case 'career':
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


// ───── taxi career fakes ─────
const career: CareerProfile = {
  version: 1,
  licensed: true,
  examScore: 82,
  rating: 4.3,
  ratedTrips: 17,
  cash: 412.6,
  trips: 19,
  distanceKm: 87.4,
  visited: [
    { name: 'Thun, Switzerland', lat: 46.7548, lon: 7.6296, trips: 12 },
    { name: 'Bern, Switzerland', lat: 46.948, lon: 7.4474, trips: 5 },
    { name: 'Zürich, Switzerland', lat: 47.3769, lon: 8.5417, trips: 2 },
  ],
};
if (P.get('career') === '1' || state === 'career') ui.setCareer(career);
if (state === 'career') setTimeout(() => (ui.setPaused(true), document.querySelector<HTMLButtonElement>('.wd-view-main .wd-menu-item[data-item="career"]')?.click()), 50);

const taxiPhase = P.get('taxi') as TaxiHudState['phase'] | null;
const taxi: TaxiHudState = {
  phase: taxiPhase ?? 'off',
  rating: 4.3,
  rank: 'City driver',
  rankProgress: 0.62,
  cash: 412.6,
  currency: 'CHF',
  fare: 18.4,
  tripDistance: 3240,
  tripTime: 372,
  passenger: { name: 'Martina Keller', trait: 'hurry', traitLabel: 'In a hurry', mood: num('mood', 0.7), say: P.get('say') ?? 'I have a train at 14:32 — can we make it?' },
  destination: 'Bahnhof Bern',
  distanceToGo: 2380,
  banner: '',
  receipt: null,
};
if (taxiPhase === 'cruising') taxi.banner = 'Passenger waving 120 m ahead — stop next to them';
if (taxiPhase === 'pickup') {
  taxi.banner = 'Stop next to Martina — she is waving at the kerb';
  taxi.distanceToGo = 85;
  taxi.passenger!.say = '';
}
if (taxiPhase === 'arrived')
  taxi.receipt = { fare: 24.8, tip: 3.5, total: 28.3, stars: 4, ratingDelta: 0.03, comment: 'Quick and smooth — I made my train. Thanks!', distance: 4120, time: 488, destination: 'Bahnhof Bern' };
const examMode = P.get('exam');
const exam: ExamHudState = { active: examMode === 'running', task: 'Follow the route to Seestrasse, then turn left', remark: 'Mirror — signal — manoeuvre. Good.', progress: 0.38, faults: 2 };
if (taxiPhase || examMode === 'running') {
  // animate the meter / mood a little unless frozen
  const t0 = performance.now();
  const tick = () => {
    if (!frozen && taxi.phase === 'ride') {
      const t = (performance.now() - t0) / 1000;
      taxi.fare = 18.4 + t * 0.05;
      taxi.tripTime = 372 + t;
      taxi.tripDistance = 3240 + t * 12;
      taxi.distanceToGo = Math.max(0, 2380 - t * 12);
    }
    ui.setExam(exam.active ? exam : null);
    ui.setTaxi(exam.active ? null : taxi);
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}
(window as unknown as { taxi: TaxiHudState; exam: ExamHudState }).taxi = taxi;
(window as unknown as { exam: ExamHudState }).exam = exam;
if (examMode === 'intro') setTimeout(() => ui.showExamIntro(() => console.log('exam: start'), () => console.log('exam: skip')), 150);
if (examMode === 'result') {
  const fail = P.get('fail') === '1';
  const res: ExamResult = {
    score: fail ? 46 : 82,
    passed: !fail,
    rating: fail ? 2.1 : 3.9,
    items: [
      { label: 'Following the route', score: 18, max: 20, note: '' },
      { label: 'Speed limits', score: fail ? 6 : 17, max: 20, note: fail ? 'Repeatedly over 50 in town' : 'Slightly fast on Frutigenstrasse' },
      { label: 'Signs and traffic lights', score: 16, max: 20, note: '' },
      { label: 'Indicating', score: fail ? 4 : 12, max: 15, note: fail ? 'No signal at 4 turns' : 'Forgot once at a roundabout' },
      { label: 'Emergency stop', score: 10, max: 10, note: '' },
      { label: 'Parking', score: fail ? 2 : 9, max: 15, note: fail ? 'Hit the kerb' : '' },
    ],
    verdict: fail ? 'Not yet safe enough — you start on a provisional licence. Drive carefully to build your rating.' : 'Calm, safe driving. Welcome to the taxi rank!',
  };
  setTimeout(() => ui.showExamResult(res, () => console.log('exam result closed')), 150);
}
if (P.get('foot') === '1') {
  frame.onFoot = true;
  setTimeout(() => {
    const tick = () => {
      ui.setPrompt('F — get in');
      requestAnimationFrame(tick);
    };
    tick();
  }, 100);
}

// ───── garage fake ─────
import type { GarageView, ShopItemView } from '../src/garage/types';
if (P.get('garage') === '1') {
  let cash = 12480;
  const st = (a: number, b: number, c: number, d: number) => [
    { label: 'Speed', value: a },
    { label: 'Acceleration', value: b },
    { label: 'Handling', value: c },
    { label: 'Comfort', value: d },
  ];
  const fmt = (v: number) => `CHF ${Math.round(v).toLocaleString('de-CH').replace(/’/g, ' ')}`;
  const owned = new Set(['hatch']);
  let active = 'hatch';
  const levels: Record<string, number> = { engine: 1, tyres: 0, brakes: 3 };
  const car = (id: string, name: string, desc: string, price: number, stats: ShopItemView['stats'], locked = ''): ShopItemView => ({
    id, kind: 'car', name, description: desc, priceText: owned.has(id) ? '' : fmt(price), owned: owned.has(id), active: active === id,
    affordable: cash >= price, level: 0, maxLevel: 0, stats, locked: owned.has(id) ? '' : locked,
  });
  const up = (id: string, name: string, desc: string, price: number, max: number): ShopItemView => ({
    id, kind: 'upgrade', name, description: desc, priceText: levels[id] >= max ? '' : fmt(price * (levels[id] + 1)), owned: levels[id] > 0, active: false,
    affordable: cash >= price * (levels[id] + 1), level: levels[id], maxLevel: max, stats: [], locked: '',
  });
  const view = (): GarageView => ({
    cashText: fmt(cash),
    cars: [
      car('hatch', 'City Hatch', 'Your trusty first taxi: cheap to run, easy to park.', 0, st(0.35, 0.3, 0.6, 0.5)),
      car('sedan', 'Comfort Sedan', 'More room, a smoother ride — passengers tip better.', 9800, st(0.5, 0.45, 0.55, 0.8)),
      car('estate', 'Estate Wagon', 'Plenty of luggage space for airport runs.', 18500, st(0.55, 0.5, 0.5, 0.75)),
      car('sport', 'Executive Sport', 'Fast and refined — VIP passengers love it.', 64000, st(0.9, 0.85, 0.8, 0.85), 'Needs rank: Intercity'),
    ],
    upgrades: [
      up('engine', 'Engine tune', '+12 % power per level.', 2400, 3),
      up('tyres', 'Sport tyres', 'More grip in corners and when braking.', 1800, 2),
      up('brakes', 'Brake kit', 'Shorter stopping distance.', 1500, 3),
    ],
    planes: [
      { id: 'c172', kind: 'plane', name: 'Skyhawk 172', description: 'Four-seat trainer — your first step into the sky.', priceText: fmt(145000), owned: false, active: false, affordable: false, level: 0, maxLevel: 0, stats: [{ label: 'Speed', value: 0.25 }, { label: 'Range', value: 0.3 }], locked: '' },
      { id: 'jet', kind: 'plane', name: 'Regional Jet', description: 'Fly passengers between cities and countries.', priceText: fmt(2800000), owned: false, active: false, affordable: false, level: 0, maxLevel: 0, stats: [{ label: 'Speed', value: 0.8 }, { label: 'Range', value: 0.7 }], locked: 'Needs rank: Airport VIP' },
    ],
  });
  const actions = {
    buy: (id: string) => {
      console.log('garage buy', id);
      if (id in levels) {
        cash -= 2400 * (levels[id] + 1);
        levels[id]++;
      } else {
        owned.add(id);
        cash -= id === 'sedan' ? 9800 : 18500;
      }
      ui.setGarage(view(), actions);
      ui.toast('Bought!', 2500);
    },
    select: (id: string) => {
      active = id;
      ui.setGarage(view(), actions);
    },
  };
  ui.setGarage(view(), actions);
  setInterval(() => ui.setGarage(view(), actions), 2000);
  setTimeout(() => {
    ui.setPaused(true);
    document.querySelector<HTMLButtonElement>('.wd-view-main .wd-menu-item[data-item="garage"]')?.click();
    const tab = P.get('tab');
    if (tab) document.querySelector<HTMLButtonElement>(`#wd-gar-t-${tab}`)?.click();
  }, 100);
}

// ───── flight fakes ─────
import type { FlightHudState } from '../src/flight/types';
const flightMode = P.get('flight');
if (flightMode) {
  const D = Math.PI / 180;
  const fs: FlightHudState = {
    tel: {
      position: new THREE.Vector3(), quaternion: new THREE.Quaternion(), velocity: new THREE.Vector3(),
      airspeed: 0, groundSpeed: 0, altitude: 560, agl: 0, verticalSpeed: 0, heading: 140 * D, pitch: 0, roll: 0, aoa: 0, g: 1,
      throttle: 0, flaps: 0, gearDown: true, wheelBrakes: 1, onGround: true, stall: false, engineRunning: true, crashed: false, touchdownRate: 0,
    },
    guide: { iata: 'ZRH', name: 'Zürich Airport', distanceKm: 92.4, bearingDeg: 62, runway: '', runwayHeadingDeg: 0, thresholdDistance: 0, lateralDeviation: 0, glideDeviation: 0, message: '' },
    stallSpeed: 25, rotateSpeed: 31, maxSpeed: 85, phase: flightMode, landingScore: -1,
  };
  const t = fs.tel;
  const g = fs.guide;
  switch (flightMode) {
    case 'parked':
      g.message = 'Full throttle (W), rotate at 110 km/h with S — gear up with G after lift-off';
      t.throttle = 0;
      break;
    case 'takeoff':
      Object.assign(t, { airspeed: 33, groundSpeed: 33, altitude: 575, agl: 15, verticalSpeed: 4.2, pitch: 9 * D, roll: -3 * D, throttle: 1, flaps: 0.3, wheelBrakes: 0, onGround: false, g: 1.1 });
      g.message = 'Positive climb — gear up (G)';
      break;
    case 'cruise':
      Object.assign(t, { airspeed: 62, groundSpeed: 66, altitude: 1850, agl: 1320, verticalSpeed: 0.3, pitch: 2 * D, roll: 18 * D, heading: 58 * D, throttle: 0.72, gearDown: false, wheelBrakes: 0, onGround: false });
      g.message = 'Cruising — press J to fast-forward to the approach';
      break;
    case 'approach':
      Object.assign(t, { airspeed: 36, groundSpeed: 35, altitude: 760, agl: 330, verticalSpeed: -3.4, pitch: -2 * D, roll: -4 * D, heading: 138 * D, throttle: 0.35, flaps: 1, gearDown: true, wheelBrakes: 0, onGround: false, stall: P.get('stall') === '1' });
      Object.assign(g, { distanceKm: 6.3, bearingDeg: 142, runway: '14', runwayHeadingDeg: 140, thresholdDistance: 6200, lateralDeviation: 42, glideDeviation: 18, message: 'Slightly high and right of the centreline — reduce power, turn left' });
      fs.phase = 'approach';
      break;
    case 'landed':
      Object.assign(t, { airspeed: 4, groundSpeed: 4, altitude: 432, agl: 0, heading: 140 * D, throttle: 0, flaps: 1, wheelBrakes: 0.8, touchdownRate: 1.4 });
      Object.assign(g, { distanceKm: 0.4, runway: '14', message: 'Welcome to Zürich — taxi off the runway' });
      fs.landingScore = 86;
      break;
    case 'crashed':
      Object.assign(t, { airspeed: 0, altitude: 600, agl: 0, crashed: true, engineRunning: false });
      fs.phase = 'crashed';
      break;
  }
  const t0 = performance.now();
  const base = { roll: t.roll, pitch: t.pitch, as: t.airspeed, alt: t.altitude };
  const tick = () => {
    if (!frozen && !t.onGround && !t.crashed) {
      const s = (performance.now() - t0) / 1000;
      t.roll = base.roll + Math.sin(s * 0.7) * 6 * D;
      t.pitch = base.pitch + Math.sin(s * 0.5) * 2 * D;
      t.airspeed = base.as + Math.sin(s * 0.3) * 3;
      t.altitude = base.alt + t.verticalSpeed * s;
    }
    ui.setFlight(fs);
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  (window as unknown as { flight: FlightHudState }).flight = fs;
}
if (P.get('planner') === '1')
  setTimeout(() => ui.showFlightPlanner({ lat: 47.4647, lon: 8.5492, iata: 'ZRH' }, (iata) => console.log('planner pick', iata)), 150);
if (P.get('planner') === 'pick')
  setTimeout(() => {
    ui.showFlightPlanner({ lat: 47.4647, lon: 8.5492, iata: 'ZRH' }, (iata) => console.log('planner pick', iata));
    setTimeout(() => {
      const inp = document.querySelector<HTMLInputElement>('#wd-fp-q')!;
      inp.value = 'tokyo';
      inp.dispatchEvent(new Event('input'));
      setTimeout(() => document.querySelector<HTMLButtonElement>('.wd-fp-item')?.click(), 300);
    }, 100);
  }, 150);
if (P.has('cruise')) {
  const c = { fromName: 'Zürich (ZRH)', toName: 'New York JFK', fromLat: 47.4647, fromLon: 8.5492, toLat: 40.6398, toLon: -73.7789, progress: num('cruise', 0.4), etaText: 'Arriving in 3 h 12 min' };
  const t0 = performance.now();
  const tick = () => {
    if (!frozen) c.progress = Math.min(1, num('cruise', 0.4) + (performance.now() - t0) / 60000);
    ui.setCruise(c);
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}
