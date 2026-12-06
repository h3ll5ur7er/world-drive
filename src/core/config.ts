/**
 * Data sources. All are free, key-less and CORS-enabled.
 */
import type { CarSpec } from './types';

export const SOURCES = {
  /**
   * Mapterhorn: global terrain (Terrarium encoding, 512 px WebP tiles). Uses
   * swissALTI3D inside Switzerland, Copernicus GLO-30 and national datasets
   * elsewhere. https://mapterhorn.com/attribution
   */
  elevation: {
    url: 'https://tiles.mapterhorn.com/{z}/{x}/{y}.webp',
    tileSize: 512,
    maxZoom: 14,
    attribution: '© Mapterhorn (swisstopo, Copernicus, …)',
  },
  /** OpenFreeMap: OpenStreetMap vector tiles in the OpenMapTiles schema. */
  vector: {
    tileJson: 'https://tiles.openfreemap.org/planet',
    maxZoom: 14,
    attribution: '© OpenStreetMap contributors, OpenMapTiles, OpenFreeMap',
  },
  imagery: {
    /** swisstopo SWISSIMAGE 10 cm orthophoto, Switzerland + Liechtenstein only. */
    swissimage: {
      url: 'https://wmts.geo.admin.ch/1.0.0/ch.swisstopo.swissimage/default/current/3857/{z}/{x}/{y}.jpeg',
      maxZoom: 20,
      attribution: '© swisstopo',
      /** lon/lat bounding box of coverage */
      bbox: [5.9, 45.8, 10.55, 47.85] as [number, number, number, number],
    },
    /** Esri World Imagery: global aerial/satellite. Free to display with attribution; not open data. */
    esri: {
      url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
      // zoom 19 exists in most cities; elsewhere the server answers with a "not yet available" placeholder,
      // which the imagery loader recognises and replaces by the enlarged zoom-18 parent
      maxZoom: 19,
      attribution: 'Imagery © Esri, Maxar, Earthstar Geographics',
    },
    /** EOX Sentinel-2 cloudless 2016 (CC BY 4.0), 10 m/px, global, fully open. */
    s2cloudless: {
      url: 'https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless_3857/default/g/{z}/{y}/{x}.jpg',
      maxZoom: 14,
      attribution: 'Sentinel-2 cloudless by EOX (Contains modified Copernicus Sentinel data 2016)',
    },
  },
  /** OSM raster tiles, for the minimap only (light usage). */
  osmRaster: {
    url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    attribution: '© OpenStreetMap contributors',
  },
  geocoder: {
    /** Nominatim search, max 1 request/s, only on explicit user action. */
    url: 'https://nominatim.openstreetmap.org/search?format=jsonv2&limit=6&q={q}',
  },
} as const;

/** Default spawn: Thun, Switzerland (Bahnhofstrasse / station area). */
export const DEFAULT_START = { lat: 46.7548, lon: 7.6296, name: 'Thun, Switzerland' };

export const PRESETS: { name: string; lat: number; lon: number }[] = [
  { name: 'Thun, Switzerland', lat: 46.7548, lon: 7.6296 },
  { name: 'Bern, Switzerland', lat: 46.948, lon: 7.4474 },
  { name: 'Zürich, Switzerland', lat: 47.3717, lon: 8.5386 },
  { name: 'Grimsel Pass, Switzerland', lat: 46.5614, lon: 8.3376 },
  { name: 'Stelvio Pass, Italy', lat: 46.5286, lon: 10.4532 },
  { name: 'Monaco', lat: 43.7384, lon: 7.4246 },
  { name: 'Paris, France', lat: 48.8738, lon: 2.295 },
  { name: 'London, UK', lat: 51.5079, lon: -0.1281 },
  { name: 'Berlin, Germany', lat: 52.5145, lon: 13.3501 },
  { name: 'Nürburgring, Germany', lat: 50.3356, lon: 6.9475 },
  { name: 'New York, USA', lat: 40.758, lon: -73.9855 },
  { name: 'San Francisco, USA', lat: 37.8021, lon: -122.4187 },
  { name: 'Los Angeles, USA', lat: 34.1016, lon: -118.3387 },
  { name: 'Rio de Janeiro, Brazil', lat: -22.9711, lon: -43.1825 },
  { name: 'Cape Town, South Africa', lat: -33.9249, lon: 18.4241 },
  { name: 'Dubai, UAE', lat: 25.1972, lon: 55.2744 },
  { name: 'Tokyo, Japan', lat: 35.6595, lon: 139.7005 },
  { name: 'Sydney, Australia', lat: -33.8568, lon: 151.2153 },
];

/** A compact hatchback — the classic driving-school car. */
export const DEFAULT_CAR: CarSpec = {
  name: 'Compact hatchback',
  mass: 1250,
  width: 1.78,
  height: 1.1,
  length: 4.25,
  wheelbase: 2.62,
  track: 1.54,
  wheelRadius: 0.316,
  wheelWidth: 0.205,
  rideHeight: 0.14,
  maxSteer: 0.61,
  steeringWheelLock: Math.PI * 2.7,
  idleRpm: 850,
  redlineRpm: 6500,
  gearRatios: [3.62, 1.95, 1.28, 0.97, 0.78, 0.65],
  reverseRatio: 3.4,
  finalDrive: 3.9,
  drive: 'fwd',
};

export function fillUrl(template: string, z: number, x: number, y: number): string {
  return template.replace('{z}', String(z)).replace('{x}', String(x)).replace('{y}', String(y));
}

export function inBbox(lon: number, lat: number, b: readonly [number, number, number, number]): boolean {
  return lon >= b[0] && lon <= b[2] && lat >= b[1] && lat <= b[3];
}
