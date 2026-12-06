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
import { DevConsole, type CheatCommand } from './dev/console';
import { GeoFrame, headingDeg } from './core/geo';
import { cruiseSeconds, flightTimeText } from './game/flightGuide';
import { BOARD_RADIUS, FlightOps, airportName, type CruiseInfo, type FlightArrival } from './game/flightOps';
import { ParkingPractice, type ParkingKind } from './game/parking';
import {
  makeGroundHit,
  type DriveInput,
  type GroundSampler,
  type Settings,
  type TransmissionMode,
  type VehicleTelemetry,
} from './core/types';
import { airportsNear, findAirport, type FlightUi } from './flight';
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
import {
  TIERS as TAXI_TIERS,
  TaxiGame,
  type CharterTrip,
  type ExamResult,
  type FareApi,
  type FlightEvent,
  type TaxiContext,
  type TaxiUi,
} from './taxi';
import { Traffic } from './traffic';
import { UI, loadSettings, saveSettings, type HudFrame, type Place } from './ui';
import { Vehicle } from './vehicle';
import { Environment } from './world/environment';
import type { RoadSpawn } from './world/roads';
import { World } from './world/world';

const PHYSICS_DT = 1 / 120;
const MAX_SUBSTEPS = 8;
/** collision groups of the chase camera's wall ray: static world only (membership 0x0008, filter 0x0001) */
const CAMERA_RAY_GROUPS = (0x0008 << 16) | 0x0001;
/** Re-centre the world frame when the player teleports farther than this from the origin. */
const REFRAME_DISTANCE = 20000;
/** …and when the aircraft has flown this far from it. */
const FLIGHT_REFRAME_DISTANCE = 100000;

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
  /** the aircraft, its airport and the flight plan */
  flight: FlightOps;
  /** the taxi is put away (the player flew off; it is brought to the aircraft after landing) */
  carStowed: boolean;
  /** the parked taxi is registered with the other road users */
  parkedListed: boolean;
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
  /** fast-forwarded flight in progress: shown instead of the loading screen */
  private cruise: { info: CruiseInfo; t0: number; dur: number } | null = null;
  /** what tapping the contextual prompt does right now */
  private promptAction: (() => void) | null = null;
  private audioMuted = false;
  /** dev cheat console (` key, pause menu, or cheat('…') in the browser console) */
  private dev = new DevConsole();
  /** start the flight school as soon as an airport is in range (set while travelling to one); performance.now() deadline */
  private schoolWanted = 0;
  /**
   * dev: drone camera replacing the player's view (the `cam` cheat, survey screenshots). `pos` and `look` are
   * metres from the player in world axes (+X east, +Y up, +Z south), or absolute world coordinates with `abs`.
   */
  devCam: { pos: [number, number, number]; look: [number, number, number]; abs?: boolean } | null = null;
  /** dev cheat: passengers never complain */
  private happyPassengers = false;
  private statsOn = new URLSearchParams(location.search).has('stats');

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
      onTeleport: (p) => {
        if (this.session?.flight.flying) this.ui.toast('Land and leave the aircraft before travelling', 3500, 'warn');
        else void this.teleportTo(p);
      },
      onSettingsChange: (s, key) => this.applySetting(s, key),
      onPauseChange: (paused) => {
        this.input.setEnabled(!paused && !!this.session?.ready);
        this.session?.flight.setPaused(paused);
      },
      onResetCar: () => this.resetCar(),
      onPromptAction: () => {
        const s = this.session;
        if (s && s.ready && !this.ui.paused) (this.promptAction ?? (() => this.toggleOnFoot(s)))();
      },
      onNavigate: (place) => {
        const s = this.session;
        if (s && s.ready && !s.flight.flying) void s.nav.setDestination(place, s.vehicle.telemetry);
      },
      onFlightPlan: () => {
        const s = this.session;
        if (s && s.ready && !this.ui.paused) s.flight.openPlanner();
      },
      onFlightSchool: () => this.flightSchool(),
      onDevConsole: () => this.dev.open(),
    });
    this.dev.register(...this.cheatCommands());
    this.dev.installGlobals(window as unknown as Record<string, unknown>);
    window.addEventListener('keydown', (e) => {
      if (e.code !== 'Backquote' || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      e.preventDefault();
      this.dev.toggle();
    });

    // a new car (or an upgrade to the one in use) is delivered by reloading the scene where the player is
    this.garage.onCarChange = () => {
      const s = this.session;
      if (!s || !s.ready) return;
      if (s.flight.flying || s.carStowed) {
        this.ui.toast('Your car will be ready at your next stop', 4000);
        return;
      }
      const p = s.vehicle.telemetry.position;
      const ll = s.frame.toLatLon(p.x, p.z);
      this.ui.toast('Your car is being delivered…', 3000);
      void this.start({ lat: ll.lat, lon: ll.lon, name: this.placeName || 'your location' });
    };
    this.garage.onChange = () => this.pushGarage();
    this.garage.onPlaneChange = () => this.session?.flight.refreshAircraft();
    window.addEventListener('resize', () => this.resize());
    window.addEventListener('keydown', (e) => {
      if ((e.code !== 'KeyK' && e.code !== 'KeyJ') || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      const s = this.session;
      if (s && s.flight.flying) {
        // in the air J fast-forwards the flight
        if (e.code === 'KeyJ' && s.ready && !this.ui.paused) s.flight.cruise();
        return;
      }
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
    s.flight.dispose();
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

  /**
   * Build the world around `place`. With `arrival` the player comes by air: the aircraft continues its
   * flight there (on final for the destination after a fast-forward) and the taxi is brought along.
   */
  /** a journey requested while another world was loading (see teleportTo) */
  private pendingTravel: Place | null = null;

  private async start(place: Place, arrival: FlightArrival | null = null): Promise<void> {
    if (this.starting) return;
    this.starting = true;
    void this.audio.unlock();
    this.ui.showHud(false);
    // a fast-forwarded flight shows its own en-route screen instead
    const loading = (f: number, label: string) => {
      if (!this.cruise) this.ui.showLoading(f, label);
    };
    loading(0.02, arrival ? 'Entering new airspace…' : `Travelling to ${place.name}…`);
    this.input.setEnabled(false);
    try {
      // a passenger on board the aircraft comes along to the new world
      const charter = arrival ? charterOf(this.session) : null;
      this.disposeSession();
      const settings = this.settings;
      const frame = new GeoFrame(place.lat, place.lon);
      const scene = new THREE.Scene();
      const physics = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
      physics.timestep = PHYSICS_DT;

      const env = new Environment(scene, this.renderer, { quality: settings.quality, lat: place.lat, lon: place.lon });
      env.setTimeOfDay(settings.timeOfDay);
      const world = new World({ frame, scene, renderer: this.renderer, rapier: RAPIER, physics, settings });
      world.setNight(env.isNight);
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
          const y = vehicle.telemetry.position.y;
          world.sample(x, z, camHit, y + 0.5);
          const h = camHit.height;
          // Ground well above the car a few metres behind it: a hillside, or the ground put back over a
          // tunnel near its portal (which would lift the camera out of the tube, into the hill: a black
          // screen). Ask again from below: a hillside answers the same, a tunnel answers with its floor.
          if (h > y + 1.6) {
            if (world.sample(x, z, camHit, y - 1.2) && camHit.height < h) return camHit.height;
            // beside the lanes inside a covered tunnel the terrain is not cut away: the camera is inside the
            // tube there (under the lid), so its floor is the car's level, not that terrain
            const lid = world.lidHeightAt(x, z);
            if (lid === lid && lid > y + 2) return y - 0.6;
          }
          return h;
        },
      };
      // solid things between the car and the chase camera (static world only: houses, tree trunks, tunnel walls)
      const camRay = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
      const cameraObstacle = (ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, max: number): number => {
        camRay.origin.x = ox;
        camRay.origin.y = oy;
        camRay.origin.z = oz;
        camRay.dir.x = dx;
        camRay.dir.y = dy;
        camRay.dir.z = dz;
        const hit = physics.castRay(camRay, max, true, undefined, CAMERA_RAY_GROUPS);
        return hit ? hit.timeOfImpact : max;
      };
      const rig = new CameraRig(this.camera, cameraGround, cameraObstacle);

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
      const flight = new FlightOps({
        frame,
        scene,
        world,
        camera: this.camera,
        overlay: document.body,
        ui: this.ui as unknown as Partial<FlightUi>,
        canFly: () => this.garage.canFly(),
        payForFlight: () => this.garage.payForFlight(),
        toast,
        travel: (a, info) => void this.travelByAir(a, info),
        requestLeave: () => {
          if (this.session === session && session.ready && !this.ui.paused) this.leaveAircraft(session);
        },
        onEvent: (e) => (taxi as unknown as Partial<CharterApi>).flightEvent?.(e),
        isNight: () => env.isNight,
        volume: () => this.settings.masterVolume,
        lessonDone: (r) => {
          if (this.session === session) this.finishLesson(session, r);
        },
        touch: () => matchMedia('(pointer: coarse)').matches,
        units: () => this.settings.units,
      });
      const taxiCtx: TaxiContext & { airfield: () => ReturnType<FlightOps['airfield']>; canFly: () => boolean } = {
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
        // flying: passengers near an airport may want to be flown somewhere
        airfield: () => flight.airfield(),
        canFly: () => this.garage.canFly().ok,
      };
      const taxi = new TaxiGame(taxiCtx);
      taxi.alwaysHappy = this.happyPassengers;
      if (charter) (taxi as unknown as Partial<CharterApi>).resumeCharter?.(charter);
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
        onFoot: () => session.onFoot || flight.flying,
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
        flight,
        carStowed: false,
        parkedListed: false,
        ready: false,
      };
      this.session = session;

      if (arrival) {
        // the taxi is put away until the aircraft has landed
        this.stowCar(session);
        await flight.arrive(arrival);
        if (arrival.cruise) {
          // let the runway appear before the curtain lifts, and the en-route screen finish
          await waitFor(() => this.session !== session || flight.runwayLoaded(), 20000);
          const c = this.cruise;
          if (c) await waitFor(() => performance.now() - c.t0 >= c.dur, c.dur + 1000);
        }
        if (this.session !== session) return;
        this.perf.hold(3000);
      } else {
        await world.loadInitial(0, 0, loading);
        this.spawnAt(session, 0, 0, true);
      }
      session.ready = true;
      (window as unknown as { __ready: boolean }).__ready = true;
      this.ui.setAttribution(world.attribution() + (SIGNS_ENABLED ? ' · Signals & signs: OSM via Overpass API' : ''));
      this.ui.hideLoading();
      this.ui.showHud(true);
      this.input.setEnabled(!this.ui.paused);
      this.acc = 0;
      this.last = performance.now();
      if (!arrival) {
        this.setHint(startHint(settings.transmission), 9000);
        this.offerExam(session);
      }
      setHash(place.lat, place.lon);
    } catch (err) {
      console.error(err);
      this.disposeSession();
      this.ui.hideLoading();
      this.ui.toast(`Could not load this location: ${(err as Error).message}`, 7000, 'warn');
      this.ui.showStartMenu(place);
    } finally {
      this.starting = false;
      if (this.cruise) {
        this.cruise = null;
        (this.ui as unknown as Partial<FlightUi>).setCruise?.(null);
      }
      this.travelPending();
    }
  }

  /** Continue the flight in a world rebuilt around the destination (fast-forward) or around the aircraft. */
  private async travelByAir(a: FlightArrival, info: CruiseInfo | null): Promise<void> {
    // never from inside a frame: the session is replaced
    await Promise.resolve();
    if (this.starting) return;
    let place: Place = { lat: a.lat, lon: a.lon, name: 'new airspace' };
    const dest = info ? findAirport(a.destIata) : null;
    if (info && dest) {
      place = { lat: dest.lat, lon: dest.lon, name: info.toName };
      this.cruise = { info, t0: performance.now(), dur: cruiseSeconds(info.km) * 1000 };
      this.pushCruise();
    }
    await this.start(place, a);
  }

  private pushCruise(): void {
    const c = this.cruise;
    if (!c) return;
    const f = Math.min(1, (performance.now() - c.t0) / c.dur);
    const i = c.info;
    (this.ui as unknown as Partial<FlightUi>).setCruise?.({
      fromName: i.fromName,
      toName: i.toName,
      fromLat: i.fromLat,
      fromLon: i.fromLon,
      toLat: i.toLat,
      toLon: i.toLon,
      progress: f,
      etaText: flightTimeText(i.km * (1 - f), i.speed),
    });
  }

  /** Put the taxi away: no physics, not drawn, not in anyone's way. */
  private stowCar(s: Session): void {
    if (s.carStowed) return;
    s.carStowed = true;
    s.vehicle.body.setEnabled(false);
    s.car.group.visible = false;
    this.listParked(s, false);
  }

  private unstowCar(s: Session): void {
    if (!s.carStowed) return;
    s.carStowed = false;
    s.vehicle.body.setEnabled(true);
    s.car.group.visible = true;
  }

  private listParked(s: Session, on: boolean): void {
    if (on === s.parkedListed) return;
    s.parkedListed = on;
    if (on) s.actors.add(s.parked);
    else s.actors.remove(s.parked);
  }

  /** After a flight the taxi waits beside the aircraft (beyond the left wingtip). */
  private deliverTaxi(s: Session): void {
    const a = s.flight.aircraft;
    if (!a) return;
    const t = a.telemetry;
    const tel = s.vehicle.telemetry;
    if (!s.carStowed && tel.position.distanceTo(t.position) < 250) return;
    const h = t.heading;
    const side = a.spec.span / 2 + 3.5;
    const x = t.position.x - Math.cos(h) * side - Math.sin(h);
    const z = t.position.z - Math.sin(h) * side + Math.cos(h);
    if (!s.world.sample(x, z, SPAWN_HIT, t.position.y)) return; // not loaded yet: try again next frame
    this.unstowCar(s);
    s.vehicle.teleport(x, z, h, SPAWN_HIT.height);
    s.vehicle.updateTelemetry(0);
    s.car.update(tel, 0);
    s.taxi.reset();
    s.signs.resetPlayer();
    this.ui.toast('Your taxi is waiting beside the aircraft', 4000);
  }

  private boardAircraft(s: Session, offer = true): void {
    const pilot = loadPilot();
    const ui = this.ui as unknown as Partial<LessonUi>;
    if (offer && !pilot.offered && ui.showLessonIntro && !s.flight.schoolBlocked()) {
      // first time at an aircraft: the flight school offers its lesson
      pilot.offered = true;
      savePilot(pilot);
      ui.showLessonIntro(
        () => void this.beginLesson(s),
        () => this.boardAircraft(s, false),
      );
      return;
    }
    if (!s.flight.board()) return;
    s.walker.leave();
    s.onFoot = false;
    // a passenger who flies along decides where the flight goes
    const ch = (s.taxi as unknown as Partial<CharterApi>).charter;
    const dest = ch && ch.stage === 'flying' ? findAirport(ch.toIata) : null;
    if (dest) {
      s.flight.setDestination(dest);
      this.ui.toast(`Flight plan: ${ch!.passenger.name} to ${ch!.toName} (${dest.iata})`, 5000);
    }
    this.setHint('Shift = throttle · S pulls up, W pushes · A/D roll · B brakes · X gear · [ ] flaps · Z autopilot · G flight plan', 14000);
  }

  private leaveAircraft(s: Session, force = false): void {
    const h = s.flight.leave(DOOR, force);
    if (h !== h) return;
    s.walker.enter(DOOR.x, DOOR.z, h, DOOR.y);
    s.onFoot = true;
    this.deliverTaxi(s);
    if (!s.carStowed) this.listParked(s, true);
  }

  // ───────────── dev cheats ─────────────

  private cheatCommands(): CheatCommand[] {
    const live = (): Session => {
      const s = this.session;
      if (!s || !s.ready) throw new Error('Start a drive first.');
      return s;
    };
    const onOff = (a: string | undefined, cur: boolean): boolean => (a === undefined ? !cur : /^(on|1|true|yes)$/i.test(a));
    const status = (s: Session): string => {
      const p = s.taxi.profile;
      const pilot = loadPilot();
      return `${s.taxi.hud.currency} ${Math.round(s.taxi.hud.cash)} · rating ${p.rating.toFixed(2)} after ${p.ratedTrips} rides · ${s.taxi.tier.name}${p.licensed ? '' : ' · no taxi licence'} · car ${this.garage.carId()} · aircraft ${this.garage.planeId() || 'rental'}${pilot.passed ? ' · pilot’s licence' : ''}${this.happyPassengers ? ' · happy passengers' : ''}`;
    };
    const travel = (lat: number, lon: number, name: string): string => {
      const s = live();
      if (s.flight.flying) this.leaveAircraft(s, true);
      void this.teleportTo({ lat, lon, name });
      return `Travelling to ${name}…`;
    };
    return [
      { name: 'status', args: '', help: 'Cash, rating, rank, car and aircraft.', quick: [{ label: 'Status', line: 'status' }], run: () => status(live()) },
      {
        name: 'money',
        args: '<amount>',
        help: 'Add cash in the local currency (negative takes it away).',
        quick: [
          { label: '+10 000', line: 'money 10000' },
          { label: '+1 million', line: 'money 1000000' },
        ],
        run: (a) => {
          const s = live();
          const n = Number(a[0]);
          if (!Number.isFinite(n) || n === 0) throw new Error('Usage: money <amount>');
          if (n > 0) s.taxi.earn(n, 'Cheat');
          else s.taxi.spend(Math.min(-n, s.taxi.hud.cash), 'Cheat');
          return status(s);
        },
      },
      {
        name: 'rating',
        args: '<0-5> [rides]',
        help: 'Set the driver rating (and the number of rated rides).',
        run: (a) => {
          const s = live();
          const r = Number(a[0]);
          if (!Number.isFinite(r)) throw new Error('Usage: rating <0-5> [rides]');
          s.taxi.devSetCareer({ licensed: true, rating: r, ratedTrips: a[1] === undefined ? undefined : Number(a[1]) });
          return status(s);
        },
      },
      {
        name: 'rank',
        args: '<1-5>',
        help: `Jump to a rank: ${TAXI_TIERS.map((t, i) => `${i + 1} ${t.name}`).join(', ')}.`,
        quick: [{ label: 'Top rank', line: `rank ${TAXI_TIERS.length}` }],
        run: (a) => {
          const s = live();
          const i = Math.round(Number(a[0])) - 1;
          const t = TAXI_TIERS[i];
          if (!t) throw new Error(`Usage: rank <1-${TAXI_TIERS.length}>`);
          s.taxi.devSetCareer({ licensed: true, rating: Math.max(t.minRating + 0.1, i === 0 ? 2.5 : 0), ratedTrips: t.minTrips + 2 });
          return status(s);
        },
      },
      {
        name: 'license',
        args: '',
        help: 'Taxi licence without the driving test.',
        quick: [{ label: 'Taxi licence', line: 'license' }],
        run: () => {
          const s = live();
          if (s.exam.active) throw new Error('The driving test is running.');
          s.taxi.devSetCareer({ licensed: true });
          return status(s);
        },
      },
      {
        name: 'unlock',
        args: '',
        help: 'Own every car (fully upgraded) and every aircraft.',
        quick: [{ label: 'Unlock all', line: 'unlock' }],
        run: () => {
          this.garage.devUnlockAll();
          return 'Everything is yours: choose a car or an aircraft in the garage (or: car <id>, plane <id>).';
        },
      },
      { name: 'car', args: '<id>', help: 'Drive this car (hatch, saloon, van, ev, …) without paying.', run: (a) => this.garage.devUse('car:' + (a[0] ?? '')).message },
      {
        name: 'plane',
        args: '<id>',
        help: 'Fly this aircraft (piston-twin, turboprop, bizjet) without paying.',
        quick: [{ label: 'Business jet', line: 'plane bizjet' }],
        run: (a) => this.garage.devUse('plane:' + (a[0] ?? '')).message,
      },
      {
        name: 'happy',
        args: '[on|off]',
        help: 'Passengers stay delighted whatever you do and never walk off.',
        quick: [{ label: 'Happy passengers', line: 'happy' }],
        run: (a) => {
          this.happyPassengers = onOff(a[0], this.happyPassengers);
          if (this.session) this.session.taxi.alwaysHappy = this.happyPassengers;
          return `Happy passengers: ${this.happyPassengers ? 'on' : 'off'}`;
        },
      },
      {
        name: 'finish',
        args: '',
        help: 'End the current ride here as if you had arrived (paid and rated).',
        quick: [{ label: 'Finish ride', line: 'finish' }],
        run: () => (live().taxi.devFinishRide() ? 'Ride finished.' : '! No passenger on board (or the passenger still has to fly).'),
      },
      {
        name: 'goto',
        args: '<lat> <lon> | <IATA>',
        help: 'Travel to coordinates or to an airport code.',
        run: (a) => {
          if (a.length === 1) {
            const ap = findAirport(a[0].toUpperCase());
            if (!ap) throw new Error(`No airport "${a[0]}".`);
            return travel(ap.lat, ap.lon, airportName(ap));
          }
          const lat = Number(a[0]);
          const lon = Number(a[1]);
          if (!(Math.abs(lat) <= 85) || !(Math.abs(lon) <= 180)) throw new Error('Usage: goto <lat> <lon> | goto <IATA>');
          return travel(lat, lon, `${lat.toFixed(4)}, ${lon.toFixed(4)}`);
        },
      },
      {
        name: 'airport',
        args: '',
        help: 'Travel to the nearest airport (your aircraft waits under the blue light column).',
        quick: [{ label: 'Nearest airport', line: 'airport' }],
        run: () => {
          const s = live();
          const p = s.flight.flying && s.flight.aircraft ? s.flight.aircraft.telemetry.position : s.onFoot ? s.walker.position : s.vehicle.telemetry.position;
          const ll = s.frame.toLatLon(p.x, p.z);
          const near = airportsNear(ll.lat, ll.lon, 400)[0] ?? airportsNear(ll.lat, ll.lon, 21000)[0];
          if (!near) throw new Error('No airport found.');
          return travel(near.airport.lat, near.airport.lon, airportName(near.airport));
        },
      },
      {
        name: 'school',
        args: '',
        help: 'Start the flight-school lesson at the nearest airport (again: end it).',
        quick: [{ label: 'Flight school', line: 'school' }],
        run: () => {
          live();
          this.flightSchool();
          return 'Flight school…';
        },
      },
      {
        name: 'skip',
        args: '[landing]',
        help: 'Flight school: jump to the next step, or straight to the approach and landing.',
        quick: [
          { label: 'Lesson: next step', line: 'skip' },
          { label: 'Lesson: to the landing', line: 'skip landing' },
        ],
        run: (a) => {
          const sc = live().flight.school;
          if (!sc) throw new Error('No lesson is running (start one with: school).');
          if (a[0] === 'landing') sc.skipToLanding();
          else sc.skipStep();
          return sc.hud.task || 'ok';
        },
      },
      {
        name: 'exam',
        args: '',
        help: 'Take the driving test (again).',
        run: () => {
          const s = live();
          if (s.onFoot || s.flight.flying) throw new Error('Get into your taxi first.');
          return s.exam.start(s.vehicle.telemetry) ? 'The examiner gets in.' : '! No suitable test route here.';
        },
      },
      {
        name: 'time',
        args: '<0-24>',
        help: 'Time of day.',
        run: (a) => {
          const h = Number(a[0]);
          if (!(h >= 0 && h <= 24)) throw new Error('Usage: time <0-24>');
          const next = { ...this.settings, timeOfDay: h };
          this.applySetting(next, 'timeOfDay');
          return `It is ${h}:00.`;
        },
      },
      {
        name: 'cam',
        args: 'off | <height> [back] [heading]',
        help: 'Drone view: metres above the player, metres behind, compass direction it looks in (default: the way you face).',
        quick: [
          { label: 'Drone view', line: 'cam 60 90' },
          { label: 'Normal view', line: 'cam off' },
        ],
        run: (a) => {
          if (!a.length || a[0] === 'off') {
            this.devCam = null;
            return 'Normal view.';
          }
          const s = live();
          const height = Number(a[0]);
          const back = a[1] === undefined ? height * 1.5 : Number(a[1]);
          if (!Number.isFinite(height) || !Number.isFinite(back)) throw new Error('Usage: cam off | cam <height> [back] [heading]');
          FWD.set(0, 0, -1).applyQuaternion(s.vehicle.telemetry.quaternion);
          const h = a[2] === undefined ? Math.atan2(FWD.x, -FWD.z) : (Number(a[2]) * Math.PI) / 180;
          this.devCam = { pos: [-Math.sin(h) * back, height, Math.cos(h) * back], look: [0, 0, 0] };
          return `Drone view from ${height} m up, ${back} m back.`;
        },
      },
      {
        name: 'stats',
        args: '[on|off]',
        help: 'Performance overlay.',
        run: (a) => {
          const on = onOff(a[0], this.statsOn);
          this.statsOn = on;
          this.perf.setOverlay(on);
          return `Stats: ${on ? 'on' : 'off'}`;
        },
      },
      {
        name: 'reset',
        args: 'yes',
        help: 'Wipe the career, the garage and the pilot record, then reload. Needs "reset yes".',
        run: (a) => {
          if (a[0] !== 'yes') throw new Error('This deletes your save. Type: reset yes');
          // nothing may write the save again before the page is gone
          this.renderer.setAnimationLoop(null);
          setTimeout(() => {
            for (const k of Object.keys(localStorage)) if (k.startsWith('taxi-worldwide.')) localStorage.removeItem(k);
            location.reload();
          }, 200);
          return 'Save deleted — reloading…';
        },
      },
    ];
  }

  // ───────────── flight school ─────────────

  /** Pause menu → Flight school: one free lesson at the nearest airport (travelling there first if need be). */
  private flightSchool(): void {
    const s = this.session;
    if (!s || !s.ready || this.starting) return;
    const fl = s.flight;
    if (fl.school) {
      // a second press ends the running lesson
      this.leaveAircraft(s, true);
      this.ui.toast('Lesson ended — you are back on the apron', 4000);
      return;
    }
    if (s.exam.active) {
      this.ui.toast('Finish the driving test first', 3500, 'warn');
      return;
    }
    if (fl.flying && fl.aircraft && !fl.aircraft.telemetry.onGround) {
      this.ui.toast('Land first', 3000, 'warn');
      return;
    }
    if (fl.hasField) {
      void this.beginLesson(s);
      return;
    }
    if (fl.flying) this.leaveAircraft(s, true);
    const p = s.onFoot ? s.walker.position : s.vehicle.telemetry.position;
    const ll = s.frame.toLatLon(p.x, p.z);
    let near = airportsNear(ll.lat, ll.lon, 400)[0];
    if (!near) near = airportsNear(ll.lat, ll.lon, 21000)[0];
    if (!near) {
      this.ui.toast('No airport found', 3000, 'warn');
      return;
    }
    this.schoolWanted = performance.now() + 120000;
    void this.teleportTo({ lat: near.airport.lat, lon: near.airport.lon, name: airportName(near.airport) });
  }

  /** Put the player into the school's trainer on the runway and start the lesson. */
  private async beginLesson(s: Session): Promise<void> {
    this.ui.toast('Flight school: the trainer is being lined up on the runway…', 5000);
    const why = await s.flight.startSchool();
    if (this.session !== s) return;
    if (why) {
      this.ui.toast(`Flight school: ${why}`, 5000, 'warn');
      return;
    }
    // straight into the pilot's seat, from the car or on foot
    if (s.onFoot) {
      s.walker.leave();
      s.onFoot = false;
    }
    const pilot = loadPilot();
    if (!pilot.offered) {
      pilot.offered = true;
      savePilot(pilot);
    }
    this.setHint('Flight school — follow the instructor’s card. Backspace repeats a part.', 10000);
  }

  private finishLesson(s: Session, r: ExamResult | null): void {
    if (!r) return;
    const pilot = loadPilot();
    const first = !pilot.passed;
    if (r.passed) {
      pilot.passed = true;
      pilot.best = Math.max(pilot.best, Math.round(r.score));
      savePilot(pilot);
      if (first) {
        // the school pays the first rental
        const bonus = Math.round(s.taxi.toLocal(SCHOOL_BONUS_USD));
        s.taxi.earn(bonus, 'Flight school');
        this.ui.toast(`Pilot’s licence! The school adds ${s.taxi.hud.currency} ${bonus} for your first rental`, 8000);
      }
    }
    const ui = this.ui as unknown as Partial<LessonUi> & Partial<TaxiUi>;
    const back = (): void => {
      if (this.session === s && s.flight.flying) this.leaveAircraft(s, true);
    };
    const again = (): void => {
      if (this.session === s) void this.beginLesson(s);
    };
    if (ui.showLessonResult) ui.showLessonResult(r, back, again);
    else if (ui.showExamResult) ui.showExamResult(r, back);
    else back();
  }

  /** Teleport: within the current frame if close enough, otherwise rebuild the world around the new place. */
  private async teleportTo(place: Place): Promise<void> {
    // asked while a world is still loading: go there as soon as that load is done (the last request wins)
    if (this.starting) {
      this.pendingTravel = place;
      return;
    }
    const s = this.session;
    if (!s || !s.ready) return this.start(place);
    if (s.flight.flying) return;
    const p = s.frame.toLocal(place.lat, place.lon);
    if (Math.hypot(p.x, p.z) > REFRAME_DISTANCE) return this.start(place);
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
      this.travelPending();
    }
  }

  /** A journey asked for during a load starts now. */
  private travelPending(): void {
    const next = this.pendingTravel;
    this.pendingTravel = null;
    if (next) void this.teleportTo(next);
  }

  /** Put the car on the nearest road to (x,z), or on the terrain there if no road is near. */
  private spawnAt(s: Session, x: number, z: number, snapCamera: boolean): void {
    const road = this.findSpawn(s, x, z);
    this.unstowCar(s);
    if (road) s.vehicle.teleport(road.x, road.z, road.heading, this.roadHeight(s, road));
    else {
      s.vehicle.teleport(x, z, 0);
      this.ui.toast('No road within 600 m of here: you are off-road.', 6000, 'warn');
    }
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
    if (s.flight.flying) {
      s.flight.reset();
      if (this.ui.paused) this.ui.setPaused(false);
      return;
    }
    this.unstowCar(s);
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
        s?.flight.setVolume(next.masterVolume);
        break;
      case 'timeOfDay':
        if (s) {
          s.env.setTimeOfDay(next.timeOfDay);
          s.car.setNight(s.env.isNight);
          s.traffic.setNight(s.env.isNight);
          s.pedestrians.setNight(s.env.isNight);
          s.signs.setNight(s.env.isNight);
          s.walker.setNight(s.env.isNight);
          s.world.setNight(s.env.isNight);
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
        if (s && s.ready && prev.quality !== next.quality && s.flight.flying) {
          void this.travelByAir(s.flight.snapshot(false), null);
        } else if (s && s.ready && prev.quality !== next.quality) {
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
    if (!s || !s.ready || this.ui.paused || s.flight.flying) return;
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

    if (this.cruise) this.pushCruise();
    const s = this.session;
    if (!s) {
      this.renderer.setClearColor(0x0b1016);
      this.renderer.clear();
      return;
    }
    this.perf.beginFrame();

    const fl = s.flight;
    let flying = fl.flying;
    if (this.schoolWanted && s.ready && !this.starting) {
      if (now > this.schoolWanted) this.schoolWanted = 0;
      else if (fl.hasField) {
        this.schoolWanted = 0;
        void this.beginLesson(s);
      }
    }
    this.input.setMode(s.onFoot || flying ? 'foot' : 'drive');
    this.input.setTouchHidden(flying);
    const input = this.input.poll(dt);
    const paused = this.ui.paused || !s.ready;

    if (s.ready) {
      if (input.pause) this.ui.togglePause();
      if (!this.ui.paused) this.handleActions(s, input);
      flying = fl.flying;
    }

    const tel = s.vehicle.telemetry;
    if (!paused) {
      // on foot the car stays parked: handbrake on, no driver input
      s.vehicle.setInput(s.onFoot || flying ? parkedInput(input) : input);
      const endPhysics = this.perf.section('physics');
      this.acc += dt;
      let steps = 0;
      const drive = !s.carStowed;
      while (this.acc >= PHYSICS_DT && steps < MAX_SUBSTEPS) {
        if (drive) s.vehicle.prePhysics(PHYSICS_DT);
        s.physics.step();
        if (drive) s.vehicle.postPhysics(PHYSICS_DT);
        this.acc -= PHYSICS_DT;
        steps++;
      }
      if (steps === MAX_SUBSTEPS) this.acc = 0;
      s.vehicle.updateTelemetry(this.acc / PHYSICS_DT);
      endPhysics();
      const endGameplay = this.perf.section('gameplay');
      if (!flying && !s.carStowed) this.watchdogs(s, dt);
      guard('parking', () => s.parking.update(tel, dt));
      // publish the player to the other road users, then let them move
      const pl = s.player;
      FWD.set(0, 0, -1).applyQuaternion(tel.quaternion);
      const carHeading = Math.atan2(FWD.x, -FWD.z);
      if (flying && fl.aircraft) {
        const at = fl.aircraft.telemetry;
        pl.x = at.position.x;
        pl.y = at.position.y;
        pl.z = at.position.z;
        pl.vx = at.velocity.x;
        pl.vz = at.velocity.z;
        pl.heading = at.heading;
        pl.halfLength = 6;
        pl.halfWidth = 6;
        const pk = s.parked;
        pk.x = tel.position.x;
        pk.y = tel.position.y;
        pk.z = tel.position.z;
        pk.heading = carHeading;
      } else if (s.onFoot) {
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
      guard('taxi', () => s.taxi.update(tel, dt, s.onFoot || flying));
      guard('exam', () => {
        const result = s.exam.update(tel, dt);
        if (result) this.finishExam(s, result);
      });
      endGameplay();
    }

    s.car.update(tel, paused ? 0 : dt);
    if (flying) s.car.setInteriorView(false);
    else if (s.onFoot) {
      if (!paused) guard('walker', () => s.walker.update(input, dt));
      s.car.setInteriorView(false);
      if (s.carStowed) this.deliverTaxi(s);
    } else {
      s.rig.update(tel, input, dt);
      s.car.setInteriorView(s.rig.interior);
    }
    // the aircraft: parked on its stand, or flown by the player (then it also owns the camera)
    const air = flying && fl.aircraft ? fl.aircraft.telemetry.position : null;
    guard('flight', () => fl.update(dt, air ?? (s.onFoot ? s.walker.position : tel.position), paused));
    const dc = this.devCam;
    if (dc) {
      const o = dc.abs ? ORIGIN : (air ?? (s.onFoot ? s.walker.position : tel.position));
      this.camera.position.set(o.x + dc.pos[0], o.y + dc.pos[1], o.z + dc.pos[2]);
      this.camera.up.set(0, 1, 0);
      this.camera.lookAt(o.x + dc.look[0], o.y + dc.look[1], o.z + dc.look[2]);
      s.car.setInteriorView(false);
    }
    if (air && s.ready && !paused) {
      if (!s.carStowed && air.distanceTo(tel.position) > 1500) this.stowCar(s);
      if (!this.starting && Math.hypot(air.x, air.z) > FLIGHT_REFRAME_DISTANCE) void this.travelByAir(fl.snapshot(false), null);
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

    this.focus.copy(air ?? (s.onFoot ? s.walker.position : tel.position));
    const endWorld = this.perf.section('world');
    s.world.update(this.focus, dt);
    endWorld();
    s.env.update(this.focus, this.camera, dt);
    // the car is not heard from the cockpit
    const mute = this.ui.paused || flying;
    if (mute !== this.audioMuted) {
      this.audioMuted = mute;
      this.audio.setPaused(mute);
    }
    this.audio.update(tel, paused ? 0 : dt, { interior: !s.onFoot && s.rig.interior });

    if (s.ready) this.updateHud(s, dt, now);

    if (this.settings.mirrors && !s.onFoot && !flying) {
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
      this.listParked(s, true);
    } else {
      const dPlane = s.flight.doorDistance(s.walker.position);
      const dCar = s.carStowed ? Infinity : s.walker.position.distanceTo(door);
      if (dPlane <= BOARD_RADIUS && dPlane < dCar) {
        this.boardAircraft(s);
        return;
      }
      if (dCar > 3.2) {
        this.ui.toast(dPlane < 60 ? 'Walk up to the aircraft door (left side) to board' : 'Walk up to your taxi to get in', 2500);
        return;
      }
      s.walker.leave();
      s.onFoot = false;
      this.listParked(s, false);
      s.rig.reset(tel);
      this.offerExam(s);
    }
  }

  /** Back in the driver's seat without walking there (teleports, world reloads). */
  private seatDriver(s: Session): void {
    if (!s.onFoot) return;
    s.walker.leave();
    s.onFoot = false;
    this.listParked(s, false);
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
    if (s.flight.flying) {
      // the aircraft reads its own controls; the game only handles getting out and starting over
      if (input.enterExit) this.leaveAircraft(s);
      if (input.reset) s.flight.reset();
      return;
    }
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
    const flying = s.flight.flying && !!s.flight.aircraft;
    const p = flying ? s.flight.aircraft!.telemetry.position : s.onFoot ? s.walker.position : tel.position;
    this.infoTimer -= dt;
    if (this.infoTimer <= 0) {
      this.infoTimer = 0.4;
      (this.ui as unknown as Partial<TaxiUi>).setCareer?.(s.taxi.profile);
      if (++this.garageTick % 5 === 0) this.pushGarage();
      const road = flying ? null : s.world.nearestRoad(p.x, p.z, 25);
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
    f.headingDeg = flying
      ? ((s.flight.aircraft!.telemetry.heading * 180) / Math.PI + 360) % 360
      : s.onFoot
        ? ((s.walker.cameraYaw * 180) / Math.PI + 360) % 360
        : headingDeg(FWD.x, FWD.z);
    f.roadName = this.roadName;
    f.placeName = this.placeName;
    f.fps = this.fps;
    f.onFoot = s.onFoot || flying;
    // taxi / exam / on-foot HUD (methods appear on the UI as that part lands)
    const tui = this.ui as unknown as Partial<TaxiUi>;
    tui.setExam?.(s.exam.active ? s.exam.hud : s.flight.school ? s.flight.school.hud : null);
    tui.setTaxi?.(s.exam.active ? null : s.taxi.hud);
    if (tui.setPrompt) {
      let prompt = '';
      this.promptAction = null;
      if (flying) {
        const pr = s.flight.prompt();
        if (pr) {
          prompt = pr.text;
          this.promptAction =
            pr.kind === 'leave' ? () => this.leaveAircraft(s) : pr.kind === 'plan' ? () => s.flight.openPlanner() : () => s.flight.cruise();
        }
      } else if (s.onFoot) {
        const dPlane = s.flight.doorDistance(s.walker.position);
        const dCar = s.carStowed ? Infinity : s.walker.position.distanceTo(this.doorPosition(s, DOOR));
        if (dPlane <= BOARD_RADIUS && dPlane < dCar) prompt = s.flight.boardLabel();
        else if (dCar <= 3.2) prompt = 'F — get in';
      }
      tui.setPrompt(prompt);
    }
    f.speedLimit = s.signs.player.speedLimit;
    f.speeding = s.signs.player.speeding;
    f.hint = now < this.hintUntil ? this.hint : s.parking.hint;
    this.ui.update(f, dt);
  }
}

const FWD = new THREE.Vector3();
const ORIGIN = new THREE.Vector3();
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

/** The taxi career's side of flying passengers (methods appear as that part lands). */
/** flight-school sheets of the UI */
interface LessonUi {
  showLessonIntro(onStart: () => void, onSkip: () => void): void;
  showLessonResult(result: ExamResult, onClose: () => void, onRetry?: () => void): void;
}

/** paid once, for the first passed lesson (covers the first aircraft rental) */
const SCHOOL_BONUS_USD = 300;
const PILOT_KEY = 'taxi-worldwide.pilot';
interface PilotRecord {
  /** the flight school has offered its lesson */
  offered: boolean;
  passed: boolean;
  best: number;
}
function loadPilot(): PilotRecord {
  try {
    const raw = JSON.parse(localStorage.getItem(PILOT_KEY) ?? 'null') as Partial<PilotRecord> | null;
    if (raw && typeof raw === 'object') return { offered: !!raw.offered, passed: !!raw.passed, best: Number.isFinite(raw.best) ? Number(raw.best) : 0 };
  } catch {
    // no storage / corrupted: a new pilot
  }
  return { offered: false, passed: false, best: 0 };
}
function savePilot(p: PilotRecord): void {
  try {
    localStorage.setItem(PILOT_KEY, JSON.stringify(p));
  } catch {
    // private mode: not remembered
  }
}

interface CharterApi {
  readonly charter: CharterTrip | null;
  resumeCharter(trip: CharterTrip): void;
  flightEvent(e: FlightEvent): void;
}

/** A passenger who is on board the aircraft (or has just landed with it): a copy to carry into the next world. */
function charterOf(s: Session | null): CharterTrip | null {
  const c = s ? (s.taxi as unknown as Partial<CharterApi>).charter : null;
  return c && (c.stage === 'flying' || c.stage === 'landed') ? (JSON.parse(JSON.stringify(c)) as CharterTrip) : null;
}

/** Resolve when `done()` is true (checked a few times a second) or after `timeout` ms. */
function waitFor(done: () => boolean, timeout: number): Promise<void> {
  const t0 = performance.now();
  return new Promise((resolve) => {
    const tick = () => {
      if (done() || performance.now() - t0 > timeout) resolve();
      else setTimeout(tick, 150);
    };
    tick();
  });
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
