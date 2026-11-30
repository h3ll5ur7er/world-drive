/**
 * OSRM route requests (FOSSGIS routing.openstreetmap.de, fallback to the OSRM
 * demo server — same API). One request per explicit user action or reroute;
 * the caller rate-limits reroutes.
 */
import type { OsrmResponse } from './route';

export const ROUTING_ENDPOINTS = [
  'https://routing.openstreetmap.de/routed-car/route/v1/driving/',
  'https://router.project-osrm.org/route/v1/driving/',
];

export const ROUTING_ATTRIBUTION = 'Routing: OSRM / FOSSGIS';

export type RouteErrorKind = 'noroute' | 'nosegment' | 'network' | 'server' | 'aborted';

export class RouteError extends Error {
  constructor(
    readonly kind: RouteErrorKind,
    message: string,
  ) {
    super(message);
  }
}

export interface RouteRequest {
  fromLat: number;
  fromLon: number;
  toLat: number;
  toLon: number;
  /** compass heading of the car (deg) to constrain the start direction; omit for none */
  bearing?: number;
  /** ± tolerance for the bearing (deg) */
  bearingRange?: number;
}

export function routeUrl(base: string, q: RouteRequest): string {
  const f = (v: number) => v.toFixed(6);
  let url = `${base}${f(q.fromLon)},${f(q.fromLat)};${f(q.toLon)},${f(q.toLat)}?overview=false&geometries=polyline6&steps=true`;
  if (q.bearing !== undefined && Number.isFinite(q.bearing)) {
    const b = Math.round(((q.bearing % 360) + 360) % 360);
    // the bearing only applies if a matching road is close; otherwise OSRM says NoSegment and we retry without
    url += `&bearings=${b},${Math.round(q.bearingRange ?? 60)};&radiuses=35;unlimited`;
  }
  return url;
}

type Fetch = (url: string, init?: { signal?: AbortSignal; headers?: Record<string, string> }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

async function fetchOne(fetchFn: Fetch, url: string, signal?: AbortSignal): Promise<OsrmResponse> {
  let res;
  try {
    res = await fetchFn(url, { signal, headers: { Accept: 'application/json' } });
  } catch (err) {
    if (signal?.aborted) throw new RouteError('aborted', 'aborted');
    throw new RouteError('network', `Routing service unreachable (${(err as Error)?.message ?? err})`);
  }
  let body: OsrmResponse | null = null;
  try {
    body = (await res.json()) as OsrmResponse;
  } catch {
    body = null;
  }
  if (signal?.aborted) throw new RouteError('aborted', 'aborted');
  if (body && typeof body.code === 'string') {
    if (body.code === 'Ok' && body.routes?.length) return body;
    if (body.code === 'NoRoute' || body.code === 'Ok') throw new RouteError('noroute', body.message || 'No route found');
    if (body.code === 'NoSegment') throw new RouteError('nosegment', body.message || 'No road near the start or destination');
    if (body.code === 'TooBig') throw new RouteError('noroute', 'Destination too far away for the routing service');
    if (res.status >= 400 && res.status < 500 && body.code !== 'InvalidUrl') throw new RouteError('noroute', body.message || body.code);
  }
  throw new RouteError('server', `Routing service error (HTTP ${res.status}${body?.message ? `: ${body.message}` : ''})`);
}

/**
 * Fetches a route. Tries the primary endpoint, then the fallback on network/server
 * errors. With a bearing, a NoSegment answer is retried once without it.
 */
export async function fetchRoute(q: RouteRequest, signal?: AbortSignal, fetchFn: Fetch = (u, i) => fetch(u, i)): Promise<OsrmResponse> {
  let lastErr: RouteError | null = null;
  for (const base of ROUTING_ENDPOINTS) {
    try {
      try {
        return await fetchOne(fetchFn, routeUrl(base, q), signal);
      } catch (err) {
        if (err instanceof RouteError && err.kind === 'nosegment' && q.bearing !== undefined) {
          return await fetchOne(fetchFn, routeUrl(base, { ...q, bearing: undefined }), signal);
        }
        throw err;
      }
    } catch (err) {
      const e = err instanceof RouteError ? err : new RouteError('network', String(err));
      // a definite answer (no route / aborted) is not retried on the other server
      if (e.kind !== 'network' && e.kind !== 'server') throw e;
      lastErr = e;
    }
  }
  throw lastErr ?? new RouteError('network', 'Routing service unreachable');
}
