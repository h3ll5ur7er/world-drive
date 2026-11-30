/**
 * Geodesy helpers and the local world frame.
 *
 * WORLD FRAME (used by every module):
 *   +X = east, +Y = up, +Z = south  (so north is -Z; right-handed, three.js Y-up)
 *   units are metres. Y is elevation above sea level in true metres (not
 *   relative to the origin) so a spot in Thun sits at y ≈ 560.
 *
 * The frame is a Web-Mercator plane scaled by cos(lat0) so that distances near
 * the origin are true metres. That keeps XYZ map tiles axis-aligned squares in
 * world space, which makes tile streaming trivial. Scale error grows slowly
 * with north/south distance from the origin (~0.3 % at 20 km at 47°N).
 */

export const EARTH_CIRCUMFERENCE = 40075016.686;

/** Zoom level whose tiles are the streaming unit ("chunk") of the near world. */
export const CHUNK_ZOOM = 14;

export interface TileId {
  z: number;
  x: number;
  y: number;
}

export interface Bounds2 {
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
}

export function tileKey(z: number, x: number, y: number): string {
  return `${z}/${x}/${y}`;
}

/** Longitude → normalised mercator x in [0,1). */
export function lonToMercX(lon: number): number {
  return (lon + 180) / 360;
}

/** Latitude → normalised mercator y in [0,1], 0 = north. */
export function latToMercY(lat: number): number {
  const s = Math.sin((lat * Math.PI) / 180);
  return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI);
}

export function mercXToLon(mx: number): number {
  return mx * 360 - 180;
}

export function mercYToLat(my: number): number {
  return (Math.atan(Math.sinh(Math.PI * (1 - 2 * my))) * 180) / Math.PI;
}

export class GeoFrame {
  readonly lat0: number;
  readonly lon0: number;
  /** normalised mercator coordinates of the origin */
  readonly mx0: number;
  readonly my0: number;
  /** world metres per normalised-mercator unit */
  readonly scale: number;

  constructor(lat0: number, lon0: number) {
    this.lat0 = lat0;
    this.lon0 = lon0;
    this.mx0 = lonToMercX(lon0);
    this.my0 = latToMercY(lat0);
    this.scale = EARTH_CIRCUMFERENCE * Math.cos((lat0 * Math.PI) / 180);
  }

  mercToX(mx: number): number {
    return (mx - this.mx0) * this.scale;
  }
  mercToZ(my: number): number {
    return (my - this.my0) * this.scale;
  }
  xToMerc(x: number): number {
    return x / this.scale + this.mx0;
  }
  zToMerc(z: number): number {
    return z / this.scale + this.my0;
  }

  toLocal(lat: number, lon: number): { x: number; z: number } {
    return { x: this.mercToX(lonToMercX(lon)), z: this.mercToZ(latToMercY(lat)) };
  }

  toLatLon(x: number, z: number): { lat: number; lon: number } {
    return { lat: mercYToLat(this.zToMerc(z)), lon: mercXToLon(this.xToMerc(x)) };
  }

  /** Edge length in world metres of a tile at zoom `z`. */
  tileSize(z: number): number {
    return this.scale / 2 ** z;
  }

  /** World-space bounds of an XYZ tile. */
  tileBounds(z: number, tx: number, ty: number): Bounds2 {
    const n = 2 ** z;
    return {
      minX: this.mercToX(tx / n),
      maxX: this.mercToX((tx + 1) / n),
      minZ: this.mercToZ(ty / n),
      maxZ: this.mercToZ((ty + 1) / n),
    };
  }

  /** XYZ tile containing a world position. */
  tileAt(x: number, z: number, zoom: number): TileId {
    const n = 2 ** zoom;
    return {
      z: zoom,
      x: Math.floor(this.xToMerc(x) * n),
      y: Math.floor(this.zToMerc(z) * n),
    };
  }
}

/** Compass heading in degrees (0 = north, 90 = east) of a world-space direction. */
export function headingDeg(dx: number, dz: number): number {
  const h = (Math.atan2(dx, -dz) * 180) / Math.PI;
  return h < 0 ? h + 360 : h;
}
