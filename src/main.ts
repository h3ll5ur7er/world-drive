/**
 * World Drive — entry point: boots the renderer/UI, owns the game loop and
 * wires the modules together.
 */
import RAPIER from '@dimforge/rapier3d-compat';
import './style.css';
import * as THREE from 'three';
import { GameAudio } from './audio';
import { CameraRig } from './camera';
import { CarVisual } from './car';
import { DEFAULT_START } from './core/config';
import { GeoFrame, headingDeg } from './core/geo';
import { ParkingPractice, type ParkingKind } from './game/parking';
import {
  makeGroundHit,
  type DriveInput,
  type GroundSampler,
  type Settings,
  type TransmissionMode,
  type VehicleTelemetry,
} from './core/types';
import { InputManager } from './input';
import { DrivingExam } from './exam';
import { Garage, type GarageUi } from './garage';
import { Navigator, type NavUi } from './nav';
import { Walker } from './onfoot';
import { Pedestrians } from './pedestrians';
import { PerfGovernor } from './perf';
import { RoadSigns, type PlayerRuleState } from './signs';
import { NO_RULES, type RoadRules } from './sim/rules';
import { ActorRegistry, makeActor, type Actor } from './sim/actors';
import { TIERS as TAXI_TIERS, TaxiGame, type ExamResult, type FareApi, type TaxiUi } from './taxi';
import { Traffic } from './traffic';
import { UI, loadSettings, saveSettings, type HudFrame, type Place } from './ui';
import { Vehicle } from './vehicle';
import { Environment } from './world/environment';
import type { RoadSpawn } from './world/roads';
import { World } from './world/world';

const PHYSICS_DT = 1 / 120;
const MAX_SUBSTEPS = 8;
/** Re-centre the world frame when the player teleports farther than this from the origin. */
const REFRAME_DISTANCE = 20000;

const PIXEL_RATIO_CAP: Record<Settings['quality'], number> = { low: 1, medium: 1.5, high: 2 };

interface Session {
  frame: GeoFrame;
  scene: THREE.Scene;
  physics: RAPIER.World;
  world: World;
  env: Environment;
  vehicle: Vehicle;
  car: CarVisual;
  rig: CameraRig;
  parking: ParkingPractice;
  actors: ActorRegistry;
  player: Actor;
  traffic: Traffic;
  pedestrians: Pedestrians;
  nav: Navigator;
  signs: SignsSystem;
  walker: Walker;
  /** the driver is out of the car */
  onFoot: boolean;
  /** the parked taxi as seen by other road users while the driver walks */
  parked: Actor;
  taxi: TaxiGame;
  exam: DrivingExam;
  examOffered: boolean;
  ready: boolean;
}

class Game {
  private renderer: THREE.WebGLRenderer;
  private camera: THREE.PerspectiveCamera;
  private ui: UI;
  private input: InputManager;
  private audio = new GameAudio();
  private settings: Settings;
  private session: Session | null = null;
  private starting = false;
  private perf: PerfGovernor;
  /** cars, upgrades and aircraft the player owns (persistent across sessions) */
  private garage = new Garage();

  private last = performance.now();
  private acc = 0;
  private fps = 60;
  private hudFrame: HudFrame | null = null;
  private hint = '';
  private hintUntil = 0;
  private waterTime = 0;
  private notLoadedTime = 0;
  private hashTimer = 0;
  private roadName = '';
  private placeName = '';
  private infoTimer = 0;
  private garageTick = 0;
  private prevEngineRunning = true;
  private focus = new THREE.Vector3();

  constructor() {
    // first-time players get defaults that suit the device (phones: lower quality, fewer extras)
    this.settings = PerfGovernor.applyDeviceDefaults(loadSettings());
    // ?q=low|medium|high overrides the stored quality for this page load (not persisted)
    const q = new URLSearchParams(location.search).get('q');
    if (q === 'low' || q === 'medium' || q === 'high') this.settings = { ...this.settings, quality: q };
    const app = document.getElementById('app')!;
    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      powerPreference: 'high-performance',
      // 0.06 m (cockpit) to 200 km (far terrain) in one frustum needs more than a linear depth buffer offers
      logarithmicDepthBuffer: true,
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, PIXEL_RATIO_CAP[this.settings.quality]));
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    app.appendChild(this.renderer.domElement);
    this.camera = new THREE.PerspectiveCamera(60, window.innerWidth / window.innerHeight, 0.3, 200000);
    this.perf = new PerfGovernor(this.renderer);
    this.perf.setQuality(this.settings.quality);
    this.perf.setOverlay(new URLSearchParams(location.search).has('stats'));

    this.input = new InputManager(window);
    this.input.setEnabled(false);

    this.ui = new UI(document.getElementById('ui')!, this.settings, {
      onStart: (p) => void this.start(p),
      onTeleport: (p) => void this.teleportTo(p),
      onSettingsChange: (s, key) => this.applySetting(s, key),
      onPauseChange: (paused) => {
        this.input.setEnabled(!paused && !!this.session?.ready);
        this.audio.setPaused(paused);
      },
      onResetCar: () => this.resetCar(),
      onPromptAction: () => {
        const s = this.session;
        if (s && s.ready && !this.ui.paused) this.toggleOnFoot(s);
      },
      onNavigate: (place) => {
        const s = this.session;
        if (s && s.ready) void s.nav.setDestination(place, s.vehicle.telemetry);
      },
    });

    // a new car (or an upgrade to the one in use) is delivered by reloading the scene where the player is
    this.garage.onCarChange = () => {
      const s = this.session;
      if (!s || !s.ready) return;
      const p = s.vehicle.telemetry.position;
      const ll = s.frame.toLatLon(p.x, p.z);
      this.ui.toast('Your car is being delivered…', 3000);
      void this.start({ lat: ll.lat, lon: ll.lon, name: this.placeName || 'your location' });
    };
    this.garage.onChange = () => this.pushGarage();
    window.addEventListener('resize', () => this.resize());
    window.addEventListener('keydown', (e) => {
      if ((e.code !== 'KeyK' && e.code !== 'KeyJ') || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      this.toggleParking(e.code === 'KeyJ' ? 'bay' : 'parallel');
    });
    window.addEventListener('keydown', () => void this.audio.unlock(), { once: true });
    window.addEventListener('pointerdown', () => void this.audio.unlock(), { once: true });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && this.session?.ready && !this.ui.paused) this.ui.setPaused(true);
    });

    const initial = placeFromHash() ?? DEFAULT_START;
    // ?autostart skips the menu (used by automated smoke tests and handy for deep links)
    if (new URLSearchParams(location.search).has('autostart')) void this.start(initial);
    else this.ui.showStartMenu(initial);
    this.renderer.setAnimationLoop(() => this.frame());
  }

  private resize(): void {
    const w = window.innerWidth;
    const h = window.innerHeight;
    this.renderer.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  // ───────────── session lifecycle ─────────────

  private disposeSession(): void {
    const s = this.session;
    if (!s) return;
    this.session = null;
    s.exam.dispose();
    s.taxi.dispose();
    s.walker.dispose();
    s.nav.dispose();
    s.signs.dispose();
    s.traffic.dispose();
    s.pedestrians.dispose();
    s.parking.dispose();
    s.vehicle.dispose();
    s.car.dispose();
    s.world.dispose();
    s.env.dispose();
    s.physics.free();
  }

  private async start(place: Place): Promise<void> {
    if (this.starting) return;
    this.starting = true;
    void this.audio.unlock();
    this.ui.showHud(false);
    this.ui.showLoading(0.02, `Travelling to ${place.name}…`);
    this.input.setEnabled(false);
    try {
      this.disposeSession();
      const settings = this.settings;
      const frame = new GeoFrame(place.lat, place.lon);
      const scene = new THREE.Scene();
      const physics = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
      physics.timestep = PHYSICS_DT;

      const env = new Environment(scene, this.renderer, { quality: settings.quality, lat: place.lat, lon: place.lon });
      env.setTimeOfDay(settings.timeOfDay);
      const world = new World({ frame, scene, renderer: this.renderer, rapier: RAPIER, physics, settings });
      const carSpec = this.garage.carSpec();
      const vehicle = new Vehicle(RAPIER, physics, world, carSpec, this.garage.carTuning());
      vehicle.setTransmission(settings.transmission);
      vehicle.setSteeringAssist(settings.steeringAssist);
      vehicle.setStabilityControl(settings.stabilityControl);
      const car = new CarVisual(carSpec, { mirrors: settings.mirrors, color: this.garage.carColor() });
      car.setNight(env.isNight);
      scene.add(car.group);
      // The camera must stay on the car's level: under a bridge or inside a tunnel the "ground" for the
      // camera is the surface the car is on, not the deck or hilltop above it.
      const camHit = makeGroundHit();
      const cameraGround: GroundSampler = {
        sample: (x, z, out, yHint) => world.sample(x, z, out, yHint ?? vehicle.telemetry.position.y + 0.5),
        heightAt: (x, z) => {
          world.sample(x, z, camHit, vehicle.telemetry.position.y + 0.5);
          return camHit.height;
        },
      };
      const rig = new CameraRig(this.camera, cameraGround);

      const parking = new ParkingPractice({
        scene,
        rapier: RAPIER,
        physics,
        spec: carSpec,
        sample: (x, z, out, yHint) => world.sample(x, z, out, yHint),
        nearestRoad: (x, z, maxDist, streetsOnly) => world.nearestRoad(x, z, maxDist, streetsOnly),
        leftHandTraffic: world.leftHandTraffic,
        toast: (text, ms, kind) => this.ui.toast(text, ms, kind),
      });
      const toast = (text: string, ms?: number, kind?: 'info' | 'warn') => this.ui.toast(text, ms, kind);
      const actors = new ActorRegistry();
      const player = actors.add(makeActor('player', carSpec.length / 2, carSpec.width / 2));
      const signs: SignsSystem = SIGNS_ENABLED
        ? new RoadSigns({
            scene,
            frame,
            graph: world.graph,
            ground: world,
            actors,
            quality: settings.quality,
            leftHandTraffic: world.leftHandTraffic,
            isBuiltUp: (x, z) => world.isBuiltUp(x, z),
            toast,
          })
        : noSigns();
      signs.setNight(env.isNight);
      const traffic = new Traffic({
        scene,
        rapier: RAPIER,
        physics,
        graph: world.graph,
        ground: world,
        actors,
        quality: settings.quality,
        density: settings.traffic,
        leftHandTraffic: world.leftHandTraffic,
        rules: signs,
        toast,
      });
      const pedestrians = new Pedestrians({
        scene,
        rapier: RAPIER,
        physics,
        graph: world.graph,
        ground: world,
        actors,
        quality: settings.quality,
        density: settings.pedestrians,
        leftHandTraffic: world.leftHandTraffic,
        rules: signs,
        toast,
      });
      traffic.setNight(env.isNight);
      pedestrians.setNight(env.isNight);
      const navUi = this.ui as unknown as Partial<NavUi>;
      const nav = new Navigator({
        frame,
        ui: {
          setRoute: (route, destination) => navUi.setRoute?.(route, destination),
          setGuidance: (g) => navUi.setGuidance?.(g),
        },
        scene,
        ground: world,
        settings: () => this.settings,
        toast,
      });
      const walker = new Walker({ scene, rapier: RAPIER, physics, ground: world, camera: this.camera }, new THREE.Vector3());
      const fareApi = pedestrians as unknown as Partial<FareApi>;
      const navigate = (place: Place | null) => void nav.setDestination(place, vehicle.telemetry);
      const nearestRoad = (x: number, z: number, maxDist: number, streetsOnly?: boolean) =>
        world.nearestRoad(x, z, maxDist, streetsOnly);
      const taxi = new TaxiGame({
        frame,
        fares: {
          requestFares: (x, z, minDist, maxDist, count) => fareApi.requestFares?.(x, z, minDist, maxDist, count) ?? [],
          alight: (x, z, heading, seed) => fareApi.alight?.(x, z, heading, seed),
        },
        nearestRoad,
        placeNameAt: (x, z) => world.placeNameAt(x, z),
        navigate,
        rules: signs.player,
        settings: () => this.settings,
        toast,
        examActive: () => exam.active,
        modifiers: () => this.garage.modifiers(),
      });
      // the garage is paid from this career's purse
      this.garage.setWallet({
        cash: () => taxi.hud.cash,
        spend: (amount, reason) => taxi.spend(amount, reason),
        toLocal: (usd) => taxi.toLocal(usd),
        currency: () => taxi.hud.currency,
        tier: () => TAXI_TIERS.indexOf(taxi.tier),
        tierName: (i) => TAXI_TIERS[Math.max(0, Math.min(TAXI_TIERS.length - 1, i))].name,
      });
      const exam = new DrivingExam({
        graph: world.graph,
        nearestRoad,
        toLatLon: (x, z) => frame.toLatLon(x, z),
        navigate,
        guidance: () => nav.guidance,
        rules: signs.player,
        parking,
        onFoot: () => session.onFoot,
        settings: () => this.settings,
        toast,
      });
      const session: Session = {
        frame,
        scene,
        physics,
        world,
        env,
        vehicle,
        car,
        rig,
        parking,
        actors,
        player,
        traffic,
        pedestrians,
        nav,
        signs,
        walker,
        onFoot: false,
        parked: makeActor('car', carSpec.length / 2, carSpec.width / 2),
        taxi,
        exam,
        examOffered: false,
        ready: false,
      };
      this.session = session;

      await world.loadInitial(0, 0, (f, label) => this.ui.showLoading(f, label));
      this.spawnAt(session, 0, 0, true);
      session.ready = true;
      (window as unknown as { __ready: boolean }).__ready = true;
      this.ui.setAttribution(world.attribution() + (SIGNS_ENABLED ? ' · Signals & signs: OSM via Overpass API' : ''));
      this.ui.hideLoading();
      this.ui.showHud(true);
      this.input.setEnabled(!this.ui.paused);
      this.acc = 0;
      this.last = performance.now();
      this.setHint(startHint(settings.transmission), 9000);
      this.offerExam(session);
      setHash(place.lat, place.lon);
    } catch (err) {
      console.error(err);
      this.disposeSession();
      this.ui.hideLoading();
      this.ui.toast(`Could not load this location: ${(err as Error).message}`, 7000, 'warn');
      this.ui.showStartMenu(place);
    } finally {
      this.starting = false;
    }
  }

  /** Teleport: within the current frame if close enough, otherwise rebuild the world around the new place. */
  private async teleportTo(place: Place): Promise<void> {
    const s = this.session;
    if (!s || !s.ready) return this.start(place);
    const p = s.frame.toLocal(place.lat, place.lon);
    if (Math.hypot(p.x, p.z) > REFRAME_DISTANCE) return this.start(place);
    if (this.starting) return;
    this.starting = true;
    s.ready = false;
    this.input.setEnabled(false);
    this.ui.showLoading(0.05, `Travelling to ${place.name}…`);
    try {
      await s.world.loadInitial(p.x, p.z, (f, label) => this.ui.showLoading(f, label));
      this.spawnAt(s, p.x, p.z, true);
      this.ui.setAttribution(s.world.attribution());
    } catch (err) {
      console.error(err);
      this.ui.toast(`Could not load this location: ${(err as Error).message}`, 7000, 'warn');
    } finally {
      s.ready = true;
      this.starting = false;
      this.ui.hideLoading();
      if (this.ui.paused) this.ui.setPaused(false);
      this.input.setEnabled(true);
      this.last = performance.now();
      this.acc = 0;
    }
  }

  /** Put the car on the nearest road to (x,z), or on the terrain there if no road is near. */
  private spawnAt(s: Session, x: number, z: number, snapCamera: boolean): void {
    const road = this.findSpawn(s, x, z);
    if (road) s.vehicle.teleport(road.x, road.z, road.heading, this.roadHeight(s, road));
    else s.vehicle.teleport(x, z, 0);
    s.vehicle.updateTelemetry(0);
    s.car.update(s.vehicle.telemetry, 0);
    this.seatDriver(s);
    if (snapCamera) s.rig.reset(s.vehicle.telemetry);
    this.perf.hold(3000);
    s.taxi?.reset();
    s.traffic?.clear();
    s.pedestrians?.clear();
    s.signs?.resetPlayer();
    this.waterTime = 0;
    this.notLoadedTime = 0;
  }

  /**
   * Best road to drop the car on near (x,z): a proper street if one is within
   * a short walk, otherwise whatever is closest (driveway, parking aisle, track).
   */
  private findSpawn(s: Session, x: number, z: number): RoadSpawn | null {
    const any = s.world.nearestRoad(x, z, 600);
    const street = s.world.nearestRoad(x, z, 250, true);
    if (street && (!any || street.dist < any.dist + 150)) return street;
    return any;
  }

  /**
   * Surface height to place the car at for a spawn point. The road network's own estimate
   * (`road.y`) can be off near junction blends, so ask the ground the wheels will actually
   * use; `road.y` only picks the right level where a bridge crosses another road.
   */
  private roadHeight(s: Session, road: RoadSpawn): number {
    return s.world.sample(road.x, road.z, SPAWN_HIT, road.y + 1) ? SPAWN_HIT.height : road.y;
  }

  private resetCar(): void {
    const s = this.session;
    if (!s || !s.ready) return;
    // "reset" means: back onto the closest road, whatever it is. On foot it brings the taxi to the driver
    // (who stays where they are), so a car left far away can be called.
    const p = s.onFoot ? s.walker.position : s.vehicle.telemetry.position;
    const road = s.world.nearestRoad(p.x, p.z, 600);
    if (road) {
      s.vehicle.teleport(road.x, road.z, road.heading, this.roadHeight(s, road));
      s.vehicle.updateTelemetry(0);
      s.car.update(s.vehicle.telemetry, 0);
      if (!s.onFoot) s.rig.reset(s.vehicle.telemetry);
      this.waterTime = 0;
    } else this.spawnAt(s, p.x, p.z, true);
    if (this.ui.paused) this.ui.setPaused(false);
  }

  private applySetting(next: Settings, key: keyof Settings): void {
    const prev = this.settings;
    this.settings = next;
    const s = this.session;
    switch (key) {
      case 'transmission':
        s?.vehicle.setTransmission(next.transmission);
        break;
      case 'steeringAssist':
        s?.vehicle.setSteeringAssist(next.steeringAssist);
        break;
      case 'stabilityControl':
        s?.vehicle.setStabilityControl(next.stabilityControl);
        break;
      case 'masterVolume':
        this.audio.setVolume(next.masterVolume);
        break;
      case 'timeOfDay':
        if (s) {
          s.env.setTimeOfDay(next.timeOfDay);
          s.car.setNight(s.env.isNight);
          s.traffic.setNight(s.env.isNight);
          s.pedestrians.setNight(s.env.isNight);
          s.signs.setNight(s.env.isNight);
          s.walker.setNight(s.env.isNight);
        }
        break;
      case 'mirrors':
        s?.car.setMirrorsEnabled(next.mirrors);
        break;
      case 'traffic':
        s?.traffic.setDensity(next.traffic);
        break;
      case 'pedestrians':
        s?.pedestrians.setDensity(next.pedestrians);
        break;
      case 'imagery':
        if (s) {
          s.world.terrain.setImagery(next.imagery);
          this.ui.setAttribution(s.world.attribution());
        }
        break;
      case 'quality':
        this.perf.setQuality(next.quality);
        this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, PIXEL_RATIO_CAP[next.quality]));
        this.resize();
        if (s && s.ready && prev.quality !== next.quality) {
          // geometry detail is baked into the chunks: rebuild the world where the car is
          const p = s.vehicle.telemetry.position;
          const ll = s.frame.toLatLon(p.x, p.z);
          void this.start({ lat: ll.lat, lon: ll.lon, name: this.placeName || 'current location' });
        }
        break;
      default:
        break;
    }
  }

  private toggleParking(kind: ParkingKind): void {
    const s = this.session;
    if (!s || !s.ready || this.ui.paused) return;
    const tel = s.vehicle.telemetry;
    if (s.parking.active && !s.parking.isFinished) {
      s.parking.stop();
      this.ui.toast('Parking practice ended', 2000);
    } else if (!s.parking.start(tel, kind)) {
      // after a scored attempt K moves on to the next exercise; if there is no room for one, just end it
      if (s.parking.active) s.parking.stop();
      this.ui.toast(
        kind === 'bay'
          ? 'No room for bay parking here — try a wider street or a car park and press J'
          : 'No suitable street for parking practice here — drive onto a straight street and press K',
        4500,
        'warn',
      );
    }
  }

  private setHint(text: string, ms: number): void {
    this.hint = text;
    this.hintUntil = performance.now() + ms;
  }

  // ───────────── frame ─────────────

  private frame(): void {
    const now = performance.now();
    let dt = (now - this.last) / 1000;
    this.last = now;
    if (dt > 0.25) dt = 0.25;
    if (dt > 0) this.fps += (1 / dt - this.fps) * 0.05;

    const s = this.session;
    if (!s) {
      this.renderer.setClearColor(0x0b1016);
      this.renderer.clear();
      return;
    }
    this.perf.beginFrame();

    this.input.setMode(s.onFoot ? 'foot' : 'drive');
    const input = this.input.poll(dt);
    const paused = this.ui.paused || !s.ready;

    if (s.ready) {
      if (input.pause) this.ui.togglePause();
      if (!this.ui.paused) this.handleActions(s, input);
    }

    const tel = s.vehicle.telemetry;
    if (!paused) {
      // on foot the car stays parked: handbrake on, no driver input
      s.vehicle.setInput(s.onFoot ? parkedInput(input) : input);
      const endPhysics = this.perf.section('physics');
      this.acc += dt;
      let steps = 0;
      while (this.acc >= PHYSICS_DT && steps < MAX_SUBSTEPS) {
        s.vehicle.prePhysics(PHYSICS_DT);
        s.physics.step();
        s.vehicle.postPhysics(PHYSICS_DT);
        this.acc -= PHYSICS_DT;
        steps++;
      }
      if (steps === MAX_SUBSTEPS) this.acc = 0;
      s.vehicle.updateTelemetry(this.acc / PHYSICS_DT);
      endPhysics();
      const endGameplay = this.perf.section('gameplay');
      this.watchdogs(s, dt);
      guard('parking', () => s.parking.update(tel, dt));
      // publish the player to the other road users, then let them move
      const pl = s.player;
      FWD.set(0, 0, -1).applyQuaternion(tel.quaternion);
      const carHeading = Math.atan2(FWD.x, -FWD.z);
      if (s.onFoot) {
        // the walking driver is what traffic has to look out for; the taxi is a parked car
        const w = s.walker;
        pl.x = w.position.x;
        pl.y = w.position.y;
        pl.z = w.position.z;
        pl.vx = Math.sin(w.heading) * w.speed;
        pl.vz = -Math.cos(w.heading) * w.speed;
        pl.heading = w.heading;
        pl.halfLength = 0.3;
        pl.halfWidth = 0.3;
        const pk = s.parked;
        pk.x = tel.position.x;
        pk.y = tel.position.y;
        pk.z = tel.position.z;
        pk.heading = carHeading;
      } else {
        pl.x = tel.position.x;
        pl.y = tel.position.y;
        pl.z = tel.position.z;
        pl.vx = tel.velocity.x;
        pl.vz = tel.velocity.z;
        pl.heading = carHeading;
        pl.halfLength = s.vehicle.telemetry.spec.length / 2;
        pl.halfWidth = s.vehicle.telemetry.spec.width / 2;
      }
      guard('navigation', () => s.nav.update(tel, dt));
      guard('taxi', () => s.taxi.update(tel, dt, s.onFoot));
      guard('exam', () => {
        const result = s.exam.update(tel, dt);
        if (result) this.finishExam(s, result);
      });
      endGameplay();
    }

    s.car.update(tel, paused ? 0 : dt);
    if (s.onFoot) {
      if (!paused) guard('walker', () => s.walker.update(input, dt));
      s.car.setInteriorView(false);
    } else {
      s.rig.update(tel, input, dt);
      s.car.setInteriorView(s.rig.interior);
    }
    // after the camera moved, so "out of sight" spawn checks use this frame's view
    if (!paused) {
      // each of these is optional to the drive itself: a failure in one must not stop the others or the frame
      let end = this.perf.section('signs');
      guard('signs', () => s.signs.update(tel, dt, this.camera));
      end();
      end = this.perf.section('traffic');
      guard('traffic', () => s.traffic.update(tel, dt, this.camera));
      end();
      end = this.perf.section('pedestrians');
      guard('pedestrians', () => s.pedestrians.update(tel, dt, this.camera));
      end();
    }

    this.focus.copy(s.onFoot ? s.walker.position : tel.position);
    const endWorld = this.perf.section('world');
    s.world.update(this.focus, dt);
    endWorld();
    s.env.update(this.focus, this.camera, dt);
    this.audio.update(tel, paused ? 0 : dt, { interior: !s.onFoot && s.rig.interior });

    if (s.ready) this.updateHud(s, dt, now);

    if (this.settings.mirrors && !s.onFoot) {
      const endMirrors = this.perf.section('mirrors');
      s.car.renderMirrors(this.renderer, s.scene);
      endMirrors();
    }
    const endRender = this.perf.section('render');
    this.renderer.render(s.scene, this.camera);
    endRender();
    this.perf.endFrame();
  }

  /** Show the current shop contents in the garage screen. */
  private pushGarage(): void {
    (this.ui as unknown as Partial<GarageUi>).setGarage?.(this.garage.view(), {
      buy: (id) => {
        const r = this.garage.buy(id);
        if (r.message) this.ui.toast(r.message, 3500, r.ok ? 'info' : 'warn');
      },
      select: (id) => void this.garage.select(id),
    });
  }

  /** World position of the driver's door (left side of the car), 0.9 m out. */
  private doorPosition(s: Session, out: THREE.Vector3): THREE.Vector3 {
    const tel = s.vehicle.telemetry;
    return out
      .set(-(s.vehicle.telemetry.spec.width / 2 + 0.9), 0, 0.2)
      .applyQuaternion(tel.quaternion)
      .add(tel.position);
  }

  /** Get out of the car (only when it stands still) or back in (only when next to it). */
  private toggleOnFoot(s: Session): void {
    const tel = s.vehicle.telemetry;
    const door = this.doorPosition(s, DOOR);
    if (!s.onFoot) {
      if (Math.abs(tel.speed) > 0.8) {
        this.ui.toast('Stop the car before getting out', 2500, 'warn');
        return;
      }
      FWD.set(0, 0, -1).applyQuaternion(tel.quaternion);
      const wheelY = tel.position.y - s.vehicle.telemetry.spec.height / 2 + s.vehicle.telemetry.spec.rideHeight - s.vehicle.telemetry.spec.wheelRadius;
      s.walker.enter(door.x, door.z, Math.atan2(FWD.x, -FWD.z), wheelY);
      s.onFoot = true;
      s.actors.add(s.parked);
    } else {
      if (s.walker.position.distanceTo(door) > 3.2) {
        this.ui.toast('Walk up to your taxi to get in', 2500);
        return;
      }
      s.walker.leave();
      s.onFoot = false;
      s.actors.remove(s.parked);
      s.rig.reset(tel);
    }
  }

  /** Back in the driver's seat without walking there (teleports, world reloads). */
  private seatDriver(s: Session): void {
    if (!s.onFoot) return;
    s.walker.leave();
    s.onFoot = false;
    s.actors.remove(s.parked);
  }

  /** First drive of a career: offer the driving exam. */
  private offerExam(s: Session): void {
    if (s.examOffered || s.taxi.profile.licensed) return;
    s.examOffered = true;
    const ui = this.ui as unknown as Partial<TaxiUi>;
    if (!ui.showExamIntro) return; // UI for it not present: stay unlicensed until it is
    ui.showExamIntro(
      () => {
        if (!s.exam.start(s.vehicle.telemetry)) {
          this.ui.toast('No suitable test route here — you start with a provisional rating', 5000, 'warn');
          s.taxi.setExamResult(null);
        }
      },
      () => s.taxi.setExamResult(null),
    );
  }

  private finishExam(s: Session, result: ExamResult): void {
    s.taxi.setExamResult(result);
    (this.ui as unknown as Partial<TaxiUi>).showExamResult?.(result, () => {});
  }

  private handleActions(s: Session, input: ReturnType<InputManager['poll']>): void {
    if (input.enterExit) this.toggleOnFoot(s);
    if (input.cycleCamera && !s.onFoot) s.rig.cycle();
    if (input.reset) this.resetCar();
    if (input.cycleTransmission) {
      const order: TransmissionMode[] = ['manual-autoclutch', 'manual', 'automatic'];
      const next = order[(order.indexOf(this.settings.transmission) + 1) % order.length];
      this.settings = { ...this.settings, transmission: next };
      saveSettings(this.settings);
      this.ui.setSettings(this.settings);
      s.vehicle.setTransmission(next);
      this.ui.toast(`Transmission: ${TRANSMISSION_LABEL[next]}`, 2500);
      this.setHint(startHint(next), 6000);
    }
  }

  /** Recover from driving into a lake or outrunning the streaming. */
  private watchdogs(s: Session, dt: number): void {
    const tel = s.vehicle.telemetry;
    const p = tel.position;
    const level = s.world.waterLevelAt(p.x, p.z);
    if (level > p.y + 0.1) {
      this.waterTime += dt;
      if (this.waterTime > 1.5) {
        this.ui.toast('Splash! Towed back to the nearest road.', 3500, 'warn');
        this.resetCar();
      }
    } else this.waterTime = 0;

    if (!s.world.isLoaded(p.x, p.z)) {
      this.notLoadedTime += dt;
      if (this.notLoadedTime > 0.5) this.setHint('Loading map data…', 500);
    } else this.notLoadedTime = 0;

    if (this.prevEngineRunning && !tel.engineRunning && tel.stalled) {
      this.setHint(
        tel.transmission === 'manual'
          ? 'Engine stalled — hold the clutch (Shift) and press I to restart'
          : 'Engine stalled — press I to restart',
        6000,
      );
    }
    this.prevEngineRunning = tel.engineRunning;
  }

  private updateHud(s: Session, dt: number, now: number): void {
    const tel = s.vehicle.telemetry;
    const p = tel.position;
    this.infoTimer -= dt;
    if (this.infoTimer <= 0) {
      this.infoTimer = 0.4;
      (this.ui as unknown as Partial<TaxiUi>).setCareer?.(s.taxi.profile);
      if (++this.garageTick % 5 === 0) this.pushGarage();
      const road = s.world.nearestRoad(p.x, p.z, 25);
      this.roadName = road ? road.name : '';
      this.placeName = s.world.placeNameAt(p.x, p.z);
    }
    this.hashTimer -= dt;
    const ll = s.frame.toLatLon(p.x, p.z);
    if (this.hashTimer <= 0) {
      this.hashTimer = 3;
      setHash(ll.lat, ll.lon);
    }
    FWD.set(0, 0, -1).applyQuaternion(tel.quaternion);
    const f = (this.hudFrame ??= {
      tel,
      lat: 0,
      lon: 0,
      headingDeg: 0,
      roadName: '',
      placeName: '',
      fps: 0,
      hint: '',
    });
    f.tel = tel;
    f.lat = ll.lat;
    f.lon = ll.lon;
    f.headingDeg = s.onFoot ? ((s.walker.cameraYaw * 180) / Math.PI + 360) % 360 : headingDeg(FWD.x, FWD.z);
    f.roadName = this.roadName;
    f.placeName = this.placeName;
    f.fps = this.fps;
    f.onFoot = s.onFoot;
    // taxi / exam / on-foot HUD (methods appear on the UI as that part lands)
    const tui = this.ui as unknown as Partial<TaxiUi>;
    tui.setExam?.(s.exam.active ? s.exam.hud : null);
    tui.setTaxi?.(s.exam.active ? null : s.taxi.hud);
    if (tui.setPrompt) {
      let prompt = '';
      if (s.onFoot) prompt = s.walker.position.distanceTo(this.doorPosition(s, DOOR)) <= 3.2 ? 'F — get in' : '';
      tui.setPrompt(prompt);
    }
    f.speedLimit = s.signs.player.speedLimit;
    f.speeding = s.signs.player.speeding;
    f.hint = now < this.hintUntil ? this.hint : s.parking.hint;
    this.ui.update(f, dt);
  }
}

const FWD = new THREE.Vector3();
const DOOR = new THREE.Vector3();

/** Driver input for an unattended car: everything released, handbrake on. */
const PARKED: Partial<DriveInput> = {};
function parkedInput(live: DriveInput): DriveInput {
  const p = PARKED as DriveInput;
  if (p.handbrake !== 1) {
    Object.assign(p, live);
    for (const k of Object.keys(p) as (keyof DriveInput)[]) {
      const v = p[k];
      if (typeof v === 'boolean') (p[k] as boolean) = false;
      else if (typeof v === 'number') (p[k] as number) = 0;
    }
    p.gearSelect = null;
    p.handbrake = 1;
  }
  return p;
}

/** What the game needs from the signs module. */
type SignsSystem = RoadRules & {
  readonly player: PlayerRuleState;
  setNight(on: boolean): void;
  update(tel: VehicleTelemetry, dt: number, camera: THREE.Camera): void;
  resetPlayer(): void;
  dispose(): void;
};

/** Traffic lights and road signs are on by default; ?nosigns switches them off (for comparison / troubleshooting). */
const SIGNS_ENABLED = !new URLSearchParams(location.search).has('nosigns');

function noSigns(): SignsSystem {
  return {
    ...NO_RULES,
    player: { speedLimit: 0, speeding: false, infringement: '', infringements: 0 },
    setNight: () => {},
    update: () => {},
    resetPlayer: () => {},
    dispose: () => {},
  };
}

const failed = new Set<string>();
/** Run an optional subsystem; log its first failure instead of letting it break the frame. */
function guard(name: string, fn: () => void): void {
  try {
    fn();
  } catch (err) {
    if (!failed.has(name)) {
      failed.add(name);
      console.error(`[${name}] update failed`, err);
    }
  }
}
const SPAWN_HIT = makeGroundHit();


const TRANSMISSION_LABEL: Record<TransmissionMode, string> = {
  manual: 'Manual (you work the clutch)',
  'manual-autoclutch': 'Manual, automatic clutch',
  automatic: 'Automatic',
};

function startHint(mode: TransmissionMode): string {
  switch (mode) {
    case 'manual':
      return 'Hold clutch (Shift), select 1st (E), add a little gas (W) and release the clutch slowly';
    case 'manual-autoclutch':
      return 'Shift up with E, down with Q — R for reverse. W accelerates, S brakes';
    default:
      return 'W accelerates, S brakes — R for reverse, E for drive';
  }
}

function placeFromHash(): Place | null {
  const m = /^#(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/.exec(location.hash);
  if (!m) return null;
  const lat = Number(m[1]);
  const lon = Number(m[2]);
  if (!(Math.abs(lat) <= 85 && Math.abs(lon) <= 180)) return null;
  return { lat, lon, name: `${lat.toFixed(4)}, ${lon.toFixed(4)}` };
}

function setHash(lat: number, lon: number): void {
  history.replaceState(null, '', `#${lat.toFixed(5)},${lon.toFixed(5)}`);
}

async function boot(): Promise<void> {
  await RAPIER.init();
  const game = new Game();
  (window as unknown as { __game: Game }).__game = game;
}

boot().catch((err) => {
  console.error(err);
  document.body.insertAdjacentHTML(
    'beforeend',
    `<pre style="position:fixed;inset:0;margin:0;padding:24px;background:#111;color:#f88;font:14px monospace;white-space:pre-wrap">World Drive failed to start:\n${String(
      (err as Error)?.stack ?? err,
    )}</pre>`,
  );
});
