/**
 * Google encoded-polyline decoding (OSRM `geometries=polyline6` → precision 6).
 */

/** Decode into a flat [lat0, lon0, lat1, lon1, …] array. */
export function decodePolyline(str: string, precision = 6): Float64Array {
  const factor = 10 ** precision;
  // every point takes at least 2 characters
  const tmp = new Float64Array(str.length + 2);
  let n = 0;
  let i = 0;
  let lat = 0;
  let lon = 0;
  const len = str.length;
  while (i < len) {
    for (let k = 0; k < 2; k++) {
      let shift = 0;
      let result = 0;
      let b: number;
      do {
        if (i >= len) throw new Error('Truncated polyline');
        b = str.charCodeAt(i++) - 63;
        result |= (b & 0x1f) << shift;
        shift += 5;
      } while (b >= 0x20 && shift < 35);
      const d = result & 1 ? ~(result >>> 1) : result >>> 1;
      if (k === 0) lat += d;
      else lon += d;
    }
    tmp[n++] = lat / factor;
    tmp[n++] = lon / factor;
  }
  return tmp.slice(0, n);
}

/** Encode (used by tests / tools). */
export function encodePolyline(latlon: ArrayLike<number>, precision = 6): string {
  const factor = 10 ** precision;
  let out = '';
  let plat = 0;
  let plon = 0;
  const enc = (v: number) => {
    let x = v < 0 ? ~(v << 1) : v << 1;
    while (x >= 0x20) {
      out += String.fromCharCode((0x20 | (x & 0x1f)) + 63);
      x >>>= 5;
    }
    out += String.fromCharCode(x + 63);
  };
  for (let i = 0; i + 1 < latlon.length; i += 2) {
    const la = Math.round(latlon[i] * factor);
    const lo = Math.round(latlon[i + 1] * factor);
    enc(la - plat);
    enc(lo - plon);
    plat = la;
    plon = lo;
  }
  return out;
}
