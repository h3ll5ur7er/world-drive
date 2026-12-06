/**
 * Which side of the road traffic drives on, from a coarse table of bounding
 * boxes [west, south, east, north] of left-hand-traffic regions. Good enough
 * to spawn the car in the correct lane; it can be wrong within a few tens of
 * kilometres of some land borders.
 */
const LEFT_HAND_BOXES: readonly (readonly [number, number, number, number])[] = [
  // British Isles
  [-10.7, 51.2, 1.8, 60.9],
  [-6.5, 49.85, 1.45, 51.2],
  [-2.75, 49.1, -1.95, 49.8], // Channel Islands
  // Malta, Cyprus
  [14.15, 35.78, 14.6, 36.1],
  [32.2, 34.5, 34.7, 35.75],
  // Japan
  [122.9, 24.0, 131.5, 30.0],
  [129.3, 30.0, 134.0, 36.3],
  [134.0, 33.0, 137.5, 37.6],
  [137.5, 34.5, 142.1, 41.6],
  [139.3, 41.3, 146.0, 45.6],
  // Hong Kong, Macau
  [113.8, 22.15, 114.45, 22.57],
  [113.52, 22.1, 113.6, 22.22],
  // Indian subcontinent
  [68.1, 6.5, 88.2, 30.4],
  [61.0, 24.0, 68.1, 30.0],
  [70.0, 30.4, 77.8, 36.9],
  [88.2, 21.5, 92.6, 26.7],
  [89.8, 23.8, 95.5, 28.3],
  [79.5, 5.8, 82.0, 9.9], // Sri Lanka
  // Thailand, Malaysia, Singapore, Brunei
  [97.7, 12.5, 102.3, 20.4],
  [101.0, 14.3, 105.5, 18.3],
  [98.0, 1.1, 104.6, 12.5],
  [109.5, 0.8, 119.3, 7.4],
  // Indonesia, East Timor, Papua New Guinea
  [95.0, -11.0, 141.0, 4.5],
  [95.0, 4.5, 98.3, 6.0],
  [141.0, -11.7, 156.0, -1.0],
  // Australia, New Zealand
  [112.9, -43.7, 153.7, -10.0],
  [166.0, -47.5, 178.7, -34.0],
  // Pacific islands
  [176.8, -19.4, 180.0, -12.4], // Fiji
  [-180.0, -21.6, -171.3, -13.3], // Fiji (east of the date line), Tonga, Samoa
  [155.4, -12.0, 170.3, -5.0], // Solomon Islands, Nauru
  [169.5, 0.0, 180.0, 3.5], // Kiribati (Gilbert Islands)
  [176.0, -10.9, 179.95, -5.5], // Tuvalu
  // Southern and eastern Africa
  [11.7, -34.9, 36.0, -17.9],
  [24.1, -18.0, 41.0, -13.5],
  [28.5, -13.5, 41.0, -8.2],
  [30.9, -11.8, 41.0, -1.05],
  [29.6, -1.05, 41.0, 4.2],
  [57.3, -20.55, 57.85, -19.95], // Mauritius
  // Caribbean and the Guianas
  [-78.4, 17.7, -76.1, 18.6], // Jamaica
  [-79.5, 20.9, -72.7, 27.3], // Bahamas, Turks and Caicos
  [-61.95, 10.0, -60.45, 11.4], // Trinidad and Tobago
  [-59.7, 13.0, -59.4, 13.4], // Barbados
  [-61.4, 1.2, -54.0, 8.6], // Guyana, Suriname
];

/** Shenzhen (right-hand traffic) inside the Hong Kong box: north-west of Deep Bay, and north of the Sham Chun river. */
function isShenzhen(lat: number, lon: number): boolean {
  if (lon < 113.8 || lon > 114.45 || lat < 22.4 || lat > 22.57) return false;
  if (lon < 114.07) return lat > 22.44 + ((lon - 113.9) / 0.17) * 0.09;
  return lat > 22.535 + Math.max(0, lon - 114.16) * 0.3;
}

export function isLeftHandTraffic(lat: number, lon: number): boolean {
  if (isShenzhen(lat, lon)) return false;
  for (const b of LEFT_HAND_BOXES) {
    if (lon >= b[0] && lon <= b[2] && lat >= b[1] && lat <= b[3]) return true;
  }
  return false;
}
