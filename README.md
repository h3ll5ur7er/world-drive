# Taxi Worldwide

A browser taxi game built from real-world open data: pick any place on Earth,
pass the driving test, carry passengers through the real streets, buy better
cars — and fly your fares to other cities and countries.

**Play:** https://h3ll5ur7er.github.io/world-drive/

The idea: practising for the driving licence (parallel parking, manual
shifting, hill starts) in an open-world game is useful — it would be even
better on the streets you actually drive on. The game streams terrain, aerial
imagery and OpenStreetMap data for wherever you are and builds the 3D world
around you on the fly. The default start is Thun, Switzerland.

## The game

1. **Driving exam** — a guided test drive in your starting area (junctions,
   speed limits, an emergency stop, parking) gives you your first rating as a
   taxi driver.
2. **Fares** — some pedestrians hail you. Each has a destination and a
   character (in a hurry, nervous, strict, relaxed, tourist, VIP); the meter
   runs on distance and time, and how you drive decides the tip and the stars.
3. **Ranks** — a better rating brings longer rides: across town, to other
   towns, then well-paying airport runs.
4. **On foot** — `F` gets you out of the car and back in.
5. **Flying** — your aircraft waits at the nearest airport (a rental at
   first). Walk up to it, board, take off, file a flight plan (`G`) and
   fast-forward the cruise (`J`) to any of ~2 700 airports worldwide; the
   autopilot flies the approach and lands unless you take the stick; every
   landing is scored. Near an airport some fares are charter passengers: drive them
   to the aircraft, fly them to their city and drive them the last stretch.
   The **flight school** (pause menu, or offered at your first aircraft) is one
   free lesson in the school's trainer: take-off, climbing and turning, the
   autopilot, approach and landing. Switching the autopilot on (`Z`) while lined
   up on final lets it land for you.
6. **Garage** — money buys upgrades (engine, tyres, brakes, comfort, taxi
   equipment), faster and more comfortable cars, and aircraft (piston twin,
   turboprop, business jet).
7. **Fast travel** — places you have worked in can be reached again from the
   career screen.

## Features

- **Anywhere on Earth** — search for a city or address, paste GPS coordinates
  or a map link, use your current location, pick a preset, or click on the
  in-game map to teleport. The URL hash (`#lat,lon`) always holds your
  position, so links are shareable.
- **Real terrain** — elevation tiles (swissALTI3D in Switzerland, global
  elsewhere) with aerial imagery draped on top, and distant terrain out to the
  horizon.
- **Real streets** — roads, junctions, roundabouts, bridges and underpasses
  from OpenStreetMap, with lane markings; buildings, forests, lakes and rivers.
- **A driving-school car** — manual gearbox with a real clutch (bite point,
  stalling, hill starts), an auto-clutch mode and an automatic; handbrake,
  indicators, lights, horn; left- and right-hand traffic.
- **Views for manoeuvring** — chase, cockpit (with working mirrors), bonnet,
  top-down parking camera, orbit.
- **Traffic and pedestrians** — AI cars that follow lanes, keep their
  distance and give way at junctions and roundabouts; people on pavements and
  footpaths who wait at the kerb and cross. Density is adjustable (or off).
- **Traffic lights and road signs** — real positions from OpenStreetMap:
  signals with working phases, stop / give-way / priority / speed-limit signs,
  stop lines and zebra crossings. AI traffic and pedestrians obey them; red
  lights, stop signs, speeding and wrong-way driving are flagged.
- **Navigation** — pick a destination on the map or by search (`G`); route,
  turn-by-turn panel, route line on the road and minimap, spoken directions.
- **Parking practice** — `K` sets up a parallel-parking exercise on the street
  you are on, `J` a reverse bay-parking exercise; step-by-step coaching and a
  score.
- Keyboard, gamepad, steering wheels (best effort) and touch controls.
- Day/night cycle, procedural engine and tyre audio, minimap.

## Controls (keyboard)

| | |
|---|---|
| `W` / `S` | accelerate / brake |
| `A` / `D` | steer |
| `Space` | handbrake |
| `Shift` | clutch (manual mode) |
| `E` / `Q` | shift up / down — `1`–`6`, `R`, `N` select a gear directly |
| `T` | transmission: manual / auto-clutch / automatic |
| `I` | ignition |
| `Z` / `X` / `V` | indicators left / right / hazards |
| `F` | get out of / into the car, board / leave the aircraft |
| `L` / `H` | headlights / horn |
| `C` / `B` | change camera / look back |
| `K` / `J` | parking practice: parallel / reverse bay |
| `G` | navigate to… |
| `M` | map (click to navigate or teleport) |
| `Backspace` | put the car back on the road |
| `Esc` | pause, settings, change location |

The full list (including gamepad) is in the pause menu.

### In the aircraft

| | |
|---|---|
| `S` / `W` | pull up / push down |
| `A` / `D` | roll |
| `Q` / `E` | rudder, nose-wheel steering |
| `Shift` / `V` | throttle up / down (`Home` full, `End` idle) |
| `B` / `Space` | wheel brakes (hold) / parking brake |
| `X` | landing gear |
| `[` / `]` | flaps up / down |
| `Z` | autopilot: hold heading, altitude and speed |
| `G` | flight plan |
| `J` | fast-forward to the destination (once airborne) |
| `C` | change camera |
| `Backspace` | new aircraft on the nearest stand |

## Dev console (cheats for play-testing)

Press `` ` `` (backquote), or open **Dev console** in the pause menu (the way to
reach it on a phone: it has one-tap buttons), or type `cheat('money 50000')` /
`cheats.money(50000)` in the browser's console.

| command | |
|---|---|
| `help` | list all commands |
| `status` | cash, rating, rank, car, aircraft |
| `money <amount>` | add cash (local currency) |
| `rating <0-5> [rides]`, `rank <1-5>` | set the driver rating / jump to a rank |
| `license` | taxi licence without the driving test |
| `unlock` | own every car (fully upgraded) and aircraft |
| `car <id>`, `plane <id>` | use a car / aircraft without paying |
| `happy [on\|off]` | passengers stay delighted and never walk off |
| `finish` | end the current ride as if you had arrived |
| `goto <lat> <lon>`, `goto <IATA>`, `airport` | travel to coordinates, an airport, the nearest airport |
| `school`, `skip`, `skip landing` | start the flight lesson, skip a step, jump to the landing |
| `exam` | take the driving test again |
| `time <0-24>`, `stats [on\|off]` | time of day, performance overlay |
| `cam <height> [back] [heading]`, `cam off` | drone view of where you are |
| `reset yes` | delete the save and reload |

## Running locally

```bash
npm install
npm run dev        # http://127.0.0.1:5173
npm test           # unit + physics scenario tests
npm run build      # production build in dist/
```

`node scripts/singlefile.mjs` (after a build) writes
`dist-standalone/world-drive.html`, a single self-contained file that runs
straight from disk. CI builds both, publishes the site to GitHub Pages and
attaches the standalone file as a build artifact.

URL parameters: `?autostart` skips the start menu, `?q=low|medium|high`
overrides the graphics quality for one page load, `?stats` shows a frame-time
and triangle overlay.

## How it works

The world frame is a local Web-Mercator plane (metres, +X east, +Y up, +Z
south) centred on the chosen place. The world is streamed in chunks (zoom-14
map tiles, ~1.7 km at 47°N); for each chunk:

1. elevation + vector tiles are fetched and decoded (`src/data`),
2. the road network is built: smoothed height profiles, ribbons, junctions,
   bridges, trenches for tunnels (`src/world/roads`),
3. water is rasterised and its bed carved (`src/world/scenery`),
4. the terrain grid is deformed to fit roads and water, meshed and draped
   with imagery (`src/world/terrain`),
5. buildings and trees are placed and static colliders created
   (`src/world/scenery`, `src/world/world.ts`).

The car is a Rapier rigid body with a custom suspension / tyre / drivetrain
model (`src/vehicle`) that queries one ground function for both roads and
terrain, so what you see is what the wheels touch. Everything else — car
model, textures, audio — is generated procedurally; the only binary files in
the repository are test fixtures.

Elevation tiles are decoded by the game's own lossless-WebP decoder
(`src/data/webpLossless.ts`) and never read back through a canvas: browsers
with fingerprinting protection (Brave, Safari, Firefox) add ±1 noise to canvas
read-backs, which in a height-encoded tile becomes ±256 m spikes.

Where no detailed elevation model is published (much of Asia, Africa and Latin
America), the tiles end at the global 30 m surface model, which includes roofs
and tree tops. There the game makes its own ground from it
(`src/data/elevation.ts`): single buildings are filtered out, districts the
map knows to be high-rises are lowered to the level around them
(`src/data/builtUp.ts`), and streets are kept from climbing what is left
(`gradeLimit()` in `src/world/roads/network.ts`). It is a reconstruction, not
a survey: expect a few metres of error in such cities.

## Data sources and attribution

| Data | Source | Licence / terms |
|---|---|---|
| Elevation | [Mapterhorn](https://mapterhorn.com/attribution) terrain tiles (swisstopo swissALTI3D, Copernicus GLO-30, national datasets) | open data, see attribution page |
| Roads, buildings, land cover | [OpenStreetMap](https://www.openstreetmap.org/copyright) via [OpenFreeMap](https://openfreemap.org) (OpenMapTiles schema) | ODbL |
| Imagery, Switzerland | [swisstopo SWISSIMAGE](https://www.swisstopo.admin.ch/en/orthoimage-swissimage-10) | open government data, attribution |
| Imagery, rest of the world | Esri World Imagery | free to display with attribution; **not open data** |
| Imagery, optional | Sentinel-2 cloudless by [EOX](https://s2maps.eu) (10 m/px) | see s2maps.eu |
| Minimap | OpenStreetMap raster tiles | ODbL, light use only |
| Place search | Nominatim | ODbL, only on explicit search |
| Traffic signals, signs, crossings, speed limits | OpenStreetMap via the Overpass API (overpass-api.de, overpass.private.coffee, maps.mail.ru, overpass.osm.ch) | ODbL, one request per map tile |
| Airports and runways | [OurAirports](https://ourairports.com/data/) | public domain |
| Routing | OSRM via [FOSSGIS](https://routing.openstreetmap.de) (OSRM demo server as fallback), OpenStreetMap data | ODbL, one request per route / reroute |

All data is fetched by the browser directly from these services; there is no
backend.

## Known limitations

- Airports are built from runway data and the map's apron / taxiway shapes:
  no terminals, gates or other aircraft. There is no wind and no air traffic.
- Cars differ in performance, size and colour, not in body shape.
- Traffic lights have one phase per approach (no turn arrows or turn lanes);
  where OpenStreetMap has no sign data, rules and speed limits are guessed
  from the road class.
- Speed limits and lane counts are not in the map tiles, so road widths and
  markings are derived from the road class.
- The left/right-hand-traffic lookup is a coarse table and can be wrong near
  some borders.
- Far from the start point (tens of kilometres) the flat world frame
  accumulates scale error; teleporting re-centres it.
