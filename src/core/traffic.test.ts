import { describe, expect, it } from 'vitest';
import { isLeftHandTraffic } from './traffic';

describe('isLeftHandTraffic', () => {
  it.each([
    ['London', 51.5079, -0.1281],
    ['Dover', 51.127, 1.313],
    ['Dublin', 53.35, -6.26],
    ['Tokyo', 35.6595, 139.7005],
    ['Sapporo', 43.06, 141.35],
    ['Sydney', -33.8568, 151.2153],
    ['Auckland', -36.85, 174.76],
    ['Cape Town', -33.9249, 18.4241],
    ['Nairobi', -1.29, 36.82],
    ['Mumbai', 19.076, 72.8777],
    ['Bangkok', 13.7563, 100.5018],
    ['Singapore', 1.3521, 103.8198],
    ['Jakarta', -6.2, 106.85],
    ['Hong Kong', 22.3193, 114.1694],
  ])('%s drives on the left', (_n, lat, lon) => expect(isLeftHandTraffic(lat, lon)).toBe(true));

  it.each([
    ['Thun', 46.7548, 7.6296],
    ['Calais', 50.951, 1.858],
    ['Paris', 48.8738, 2.295],
    ['New York', 40.758, -73.9855],
    ['Seoul', 37.5665, 126.978],
    ['Busan', 35.18, 129.075],
    ['Vladivostok', 43.115, 131.885],
    ['Manila', 14.6, 120.98],
    ['Beijing', 39.9, 116.4],
    ['Rio de Janeiro', -22.9711, -43.1825],
    ['Luanda', -8.84, 13.23],
    ['Dubai', 25.1972, 55.2744],
    ['Miami', 25.76, -80.19],
  ])('%s drives on the right', (_n, lat, lon) => expect(isLeftHandTraffic(lat, lon)).toBe(false));
});
