import type {
  PlanRequest, PlanResult, Itinerary, AccessCandidate, Leg, GeoJsonLineString, LatLon,
} from './types';
import type { ParsedGhRoute } from './external';
import {
  BIKEABLE_ROUTE_TYPES, MAX_PLAUSIBLE_TOTAL_MIN,
  TRANSFER_BUFFER_MIN, MAX_HUB_FANOUT,
} from './types';
import { accessCandidates } from './candidates';
import { departuresFrom, runPattern } from './transit';
import {
  type PatternStop,
  patternCacheKey, getCachedPattern, setCachedPattern,
} from './pattern_cache';
import { labelAndSort } from './score';
import { isHub, hubName, hubCoord } from './hubs';

type PtvFn = (path: string, params?: Record<string, string | number | number[] | string[]>) => Promise<unknown>;
type ExternalMod = typeof import('./external');
type Deps = { ptv: PtvFn; external: ExternalMod };

async function defaultDeps(): Promise<Deps> {
  const { ptv } = await import('../client');
  const external = await import('./external');
  return { ptv, external };
}

const EARTH_KM = 6371;
function haversineKm(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h = Math.sin(dLat / 2) ** 2
    + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_KM * Math.asin(Math.sqrt(h));
}

type RouteResult = { km: number; min: number; geometry: GeoJsonLineString | null };
type EnrichResult = import('./external').ParsedGhRoute | null;

type SearchState = {
  req: PlanRequest;
  deps: Deps;
  seedTime: Date;
  access: AccessCandidate[];
  egress: AccessCandidate[];
  egressByStopId: Map<number, AccessCandidate>;
  accessRouteCache: Map<number, Promise<RouteResult>>;
  egressRouteCache: Map<number, Promise<RouteResult>>;
  accessEnrichCache: Map<number, Promise<EnrichResult>>;
  egressEnrichCache: Map<number, Promise<EnrichResult>>;
  warnings: string[];
};

async function bikeRouteCall(
  s: SearchState, from: LatLon, to: LatLon,
): Promise<RouteResult> {
  if (s.req.goal === 'day-ride' || s.req.goal === 'max-path') {
    const { DAY_RIDE_CUSTOM_MODEL, MAX_PATH_CUSTOM_MODEL } = await import('./types');
    const model = s.req.goal === 'max-path' ? MAX_PATH_CUSTOM_MODEL : DAY_RIDE_CUSTOM_MODEL;
    const r = await s.deps.external.ghRouteCustom(from, to, model);
    if (r) {
      return { km: r.km, min: r.min, geometry: r.geometry };
    }
    // Fall through to osrm-au on failure
  }
  return s.deps.external.osrmRoute('bicycle', from, to);
}

function accessBikeRoute(s: SearchState, a: AccessCandidate): Promise<RouteResult> {
  let p = s.accessRouteCache.get(a.stopId);
  if (!p) {
    p = bikeRouteCall(s, s.req.from, a.coord);
    s.accessRouteCache.set(a.stopId, p);
  }
  return p;
}
function egressBikeRoute(s: SearchState, e: AccessCandidate): Promise<RouteResult> {
  let p = s.egressRouteCache.get(e.stopId);
  if (!p) {
    p = bikeRouteCall(s, e.coord, s.req.to);
    s.egressRouteCache.set(e.stopId, p);
  }
  return p;
}
function accessEnrich(s: SearchState, a: AccessCandidate): Promise<EnrichResult> {
  let p = s.accessEnrichCache.get(a.stopId);
  if (!p) {
    p = s.deps.external.ghRouteBike(s.req.from, a.coord);
    s.accessEnrichCache.set(a.stopId, p);
  }
  return p;
}
function egressEnrich(s: SearchState, e: AccessCandidate): Promise<EnrichResult> {
  let p = s.egressEnrichCache.get(e.stopId);
  if (!p) {
    p = s.deps.external.ghRouteBike(e.coord, s.req.to);
    s.egressEnrichCache.set(e.stopId, p);
  }
  return p;
}

// Named so the dedupe check and the test agree on one spelling.
const PATTERN_DEGRADED_WARNING =
  'some run patterns could not be fetched (PTV throttling); itineraries may be incomplete';

async function getPattern(
  s: SearchState,
  runRef: string,
  routeType: 0 | 3,
  dateUtc?: Date,
): Promise<PatternStop[]> {
  // Shared across requests, not just within one plan: see pattern_cache.ts for
  // why (a single plan makes ~167 of these calls and PTV throttles per endpoint).
  const cacheKey = patternCacheKey(runRef, dateUtc);
  const cached = getCachedPattern(cacheKey);
  if (cached) return cached;
  try {
    const p = await runPattern(runRef, routeType, dateUtc, s.deps);
    setCachedPattern(cacheKey, p);
    return p;
  } catch {
    // A stopping pattern is leg DETAIL. Losing one — typically to PTV's
    // per-endpoint throttle — should cost us this one candidate, not the whole
    // trip. Callers already skip a pattern that doesn't contain their stop
    // (`aIdx < 0`), so an empty list degrades on the existing path. Deliberately
    // not cached: this is a transient failure, not an answer.
    //
    // Say so. Degrading silently turns "PTV is throttling us" into "the planner
    // found nothing", which is far harder to diagnose than the crash this
    // replaced. Deduped the same way the gh-route warning below is.
    if (!s.warnings.includes(PATTERN_DEGRADED_WARNING)) {
      s.warnings.push(PATTERN_DEGRADED_WARNING);
    }
    return [];
  }
}

// ---------------------------------------------------------------------------
// Bike-only: direct bike trip, no transit
// ---------------------------------------------------------------------------

async function planBikeOnly(
  req: PlanRequest, deps: Deps,
): Promise<PlanResult> {
  if (req.maxTransfers > 0) {
    throw new Error('--mode bike-only is incompatible with --max-transfers > 0');
  }
  let bikeRouting: { km: number; min: number; geometry: GeoJsonLineString | null;
                     kmOnPath?: number; ascendM?: number; descendM?: number;
                     maxSustainedGradePercent?: number; maxSustainedGradeM?: number;
                     flatFraction?: number; steepFraction?: number };
  if (req.goal === 'day-ride' || req.goal === 'max-path') {
    const { DAY_RIDE_CUSTOM_MODEL, MAX_PATH_CUSTOM_MODEL } = await import('./types');
    const model = req.goal === 'max-path' ? MAX_PATH_CUSTOM_MODEL : DAY_RIDE_CUSTOM_MODEL;
    const custom = await deps.external.ghRouteCustom(req.from, req.to, model);
    bikeRouting = custom ?? await deps.external.osrmRoute('bicycle', req.from, req.to);
  } else {
    bikeRouting = await deps.external.osrmRoute('bicycle', req.from, req.to);
  }

  // Enrichment for commute mode: gh-route call to get path/elevation if osrm-au was used
  let enrich: ParsedGhRoute | null = null;
  if (req.enrich && req.goal !== 'day-ride' && req.goal !== 'max-path') {
    enrich = await deps.external.ghRouteBike(req.from, req.to);
  }

  const km = bikeRouting.km;
  const min = bikeRouting.min;
  const kmOnPath = (bikeRouting as ParsedGhRoute).kmOnPath ?? enrich?.kmOnPath;
  const ascendM = (bikeRouting as ParsedGhRoute).ascendM ?? enrich?.ascendM;
  const descendM = (bikeRouting as ParsedGhRoute).descendM ?? enrich?.descendM;
  const maxSustainedGradePercent = (bikeRouting as ParsedGhRoute).maxSustainedGradePercent ?? enrich?.maxSustainedGradePercent;
  const maxSustainedGradeM = (bikeRouting as ParsedGhRoute).maxSustainedGradeM ?? enrich?.maxSustainedGradeM;
  const flatFraction = (bikeRouting as ParsedGhRoute).flatFraction ?? enrich?.flatFraction;
  const steepFraction = (bikeRouting as ParsedGhRoute).steepFraction ?? enrich?.steepFraction;

  if (km > req.maxBikeKm) {
    return {
      query: req,
      itineraries: [{
        labels: ['fastest', 'recommended'],
        totalTimeMin: min, bikeKm: km, bikeMin: min,
        bikeKmOnPath: kmOnPath, ascendM, descendM,
        maxSustainedGradePercent, maxSustainedGradeM, flatFraction, steepFraction,
        trainKm: 0, trainMin: 0, waitMin: 0, transfers: 0,
        constraintsViolated: ['max_bike_km'],
        legs: [{ mode: 'bike', from: req.from, to: req.to,
                 km, min, geometry: bikeRouting.geometry,
                 kmOnPath, ascendM, descendM,
                 maxSustainedGradePercent, maxSustainedGradeM,
                 flatFraction, steepFraction }],
      }],
      warnings: [`bike-only distance ${km.toFixed(1)} km exceeds --max-bike-km=${req.maxBikeKm}`],
    };
  }

  return {
    query: req,
    itineraries: [{
      labels: ['fastest', 'recommended'],
      totalTimeMin: min, bikeKm: km, bikeMin: min,
      bikeKmOnPath: kmOnPath,
      ascendM, descendM,
      maxSustainedGradePercent, maxSustainedGradeM,
      flatFraction, steepFraction,
      trainKm: 0, trainMin: 0, waitMin: 0, transfers: 0,
      legs: [{ mode: 'bike', from: req.from, to: req.to,
               km, min, geometry: bikeRouting.geometry,
               kmOnPath, ascendM, descendM,
               maxSustainedGradePercent, maxSustainedGradeM,
               flatFraction, steepFraction }],
    }],
  };
}

// ---------------------------------------------------------------------------
// K=1: single-train search
// ---------------------------------------------------------------------------

type K1Tuple = {
  access: AccessCandidate; egress: AccessCandidate;
  routeId: number; runRef: string; routeName: string;
  departUtc: string; arriveUtc: string;
};

// An arrive-by deadline is for being at the destination: the last train's arrival plus the ride
// from its station. The check on the train's arrival alone, which runs first because it needs no
// routing, let through a trip whose train was in time and whose last ride was not.
function endsAfterDeadline(s: SearchState, lastTrainArriveUtc: string, rideAfterMin: number): boolean {
  if (!s.req.arriveByUtc) return false;
  return Date.parse(lastTrainArriveUtc) + rideAfterMin * 60_000 > s.req.arriveByUtc.getTime();
}

async function planK1(s: SearchState): Promise<Itinerary[]> {
  const tuples: K1Tuple[] = [];

  await Promise.all(s.access.map(async (a) => {
    const notBefore = new Date(s.seedTime.getTime() + a.bikeMin * 60_000);
    const deps = await departuresFrom(a.stopId, a.routeType, notBefore, 60, s.deps);
    for (const d of deps) {
      if (!a.routeIds.includes(d.routeId)) continue;
      const pattern = await getPattern(s, d.runRef, a.routeType, new Date(d.departUtc));
      const aIdx = pattern.findIndex((p) => p.stopId === a.stopId);
      if (aIdx < 0) continue;
      for (let i = aIdx + 1; i < pattern.length; i++) {
        const eg = s.egressByStopId.get(pattern[i].stopId);
        if (!eg) continue;
        tuples.push({
          access: a, egress: eg,
          routeId: d.routeId, runRef: d.runRef, routeName: d.routeName,
          departUtc: d.departUtc, arriveUtc: pattern[i].arriveUtc,
        });
      }
    }
  }));

  const itineraries: Itinerary[] = [];
  for (const t of tuples) {
    if (s.req.arriveByUtc && Date.parse(t.arriveUtc) > s.req.arriveByUtc.getTime()) continue;

    const bikeOut = await accessBikeRoute(s, t.access);
    const bikeIn  = await egressBikeRoute(s, t.egress);
    if (endsAfterDeadline(s, t.arriveUtc, bikeIn.min)) continue;
    const bikeKm  = bikeOut.km + bikeIn.km;
    const bikeMin = bikeOut.min + bikeIn.min;
    const trainKm = haversineKm(t.access.coord, t.egress.coord);
    const trainMin = (Date.parse(t.arriveUtc) - Date.parse(t.departUtc)) / 60_000;
    const isArriveBy = !!s.req.arriveByUtc;
    const waitMin = isArriveBy
      ? 0
      : Math.max(0, (Date.parse(t.departUtc) - s.seedTime.getTime()) / 60_000 - bikeOut.min);
    const totalTimeMin = bikeMin + waitMin + trainMin;

    let bikeKmOnPath: number | null | undefined = undefined;
    let outEnrich: import('./external').ParsedGhRoute | null = null;
    let intoEnrich: import('./external').ParsedGhRoute | null = null;
    if (s.req.enrich) {
      const [o, i] = await Promise.all([accessEnrich(s, t.access), egressEnrich(s, t.egress)]);
      outEnrich = o; intoEnrich = i;
      if (o && i) bikeKmOnPath = o.kmOnPath + i.kmOnPath;
      else {
        bikeKmOnPath = null;
        if (!s.warnings.includes('gh-route unavailable; bike_km_on_path omitted')) {
          s.warnings.push('gh-route unavailable; bike_km_on_path omitted');
        }
      }
    }

    const ascendM = (outEnrich?.ascendM ?? 0) + (intoEnrich?.ascendM ?? 0);
    const descendM = (outEnrich?.descendM ?? 0) + (intoEnrich?.descendM ?? 0);
    const outGrade = (outEnrich?.maxSustainedGradePercent ?? 0)
      * (outEnrich?.maxSustainedGradeM ?? 0);
    const inGrade = (intoEnrich?.maxSustainedGradePercent ?? 0)
      * (intoEnrich?.maxSustainedGradeM ?? 0);
    const hardestEnrich = outGrade >= inGrade ? outEnrich : intoEnrich;
    const maxSustainedGradePercent = hardestEnrich?.maxSustainedGradePercent ?? 0;
    const maxSustainedGradeM = hardestEnrich?.maxSustainedGradeM ?? 0;
    const totalBikeKm = bikeOut.km + bikeIn.km;
    const flatFraction = totalBikeKm > 0
      ? ((outEnrich?.flatFraction ?? 0) * bikeOut.km + (intoEnrich?.flatFraction ?? 0) * bikeIn.km) / totalBikeKm
      : 0;
    const steepFraction = totalBikeKm > 0
      ? ((outEnrich?.steepFraction ?? 0) * bikeOut.km + (intoEnrich?.steepFraction ?? 0) * bikeIn.km) / totalBikeKm
      : 0;

    const legs: Leg[] = [
      { mode: 'bike', from: s.req.from, to: t.access.coord,
        km: bikeOut.km, min: bikeOut.min, geometry: bikeOut.geometry,
        kmOnPath: outEnrich?.kmOnPath,
        ascendM: outEnrich?.ascendM,
        descendM: outEnrich?.descendM,
        maxSustainedGradePercent: outEnrich?.maxSustainedGradePercent,
        maxSustainedGradeM: outEnrich?.maxSustainedGradeM,
        flatFraction: outEnrich?.flatFraction,
        steepFraction: outEnrich?.steepFraction },
      { mode: 'train', routeId: t.routeId, routeType: t.access.routeType,
        routeName: t.routeName,
        fromStopId: t.access.stopId, toStopId: t.egress.stopId,
        fromStopName: t.access.stopName, toStopName: t.egress.stopName,
        fromLat: t.access.coord.lat, fromLon: t.access.coord.lon,
        toLat: t.egress.coord.lat, toLon: t.egress.coord.lon,
        departUtc: t.departUtc, arriveUtc: t.arriveUtc, runRef: t.runRef },
      { mode: 'bike', from: t.egress.coord, to: s.req.to,
        km: bikeIn.km, min: bikeIn.min, geometry: bikeIn.geometry,
        kmOnPath: intoEnrich?.kmOnPath,
        ascendM: intoEnrich?.ascendM,
        descendM: intoEnrich?.descendM,
        maxSustainedGradePercent: intoEnrich?.maxSustainedGradePercent,
        maxSustainedGradeM: intoEnrich?.maxSustainedGradeM,
        flatFraction: intoEnrich?.flatFraction,
        steepFraction: intoEnrich?.steepFraction },
    ];

    itineraries.push({
      labels: [], totalTimeMin, bikeKm, bikeMin, bikeKmOnPath,
      ascendM, descendM,
      maxSustainedGradePercent, maxSustainedGradeM,
      flatFraction, steepFraction,
      trainKm, trainMin, waitMin, transfers: 0, legs,
    });
  }
  return itineraries;
}

// ---------------------------------------------------------------------------
// K=2: hub-based two-train fallback
// ---------------------------------------------------------------------------

type HubArrival = {
  hubStopId: number;
  hubArriveUtc: string;
  viaAccess: AccessCandidate;
  run1Ref: string;
  routeId1: number;
  routeName1: string;
  depart1Utc: string;
};

type K2Tuple = {
  access: AccessCandidate;
  egress: AccessCandidate;
  hubStopId: number;
  run1Ref: string; routeId1: number; routeName1: string;
  depart1Utc: string; arrive1Utc: string;
  run2Ref: string; routeId2: number; routeName2: string;
  depart2Utc: string; arrive2Utc: string;
};

async function planK2Hubs(s: SearchState): Promise<Itinerary[]> {
  const hubArrivals: HubArrival[] = [];

  await Promise.all(s.access.map(async (a) => {
    const notBefore = new Date(s.seedTime.getTime() + a.bikeMin * 60_000);
    const deps = await departuresFrom(a.stopId, a.routeType, notBefore, 60, s.deps);
    for (const d of deps) {
      if (!a.routeIds.includes(d.routeId)) continue;
      const pattern = await getPattern(s, d.runRef, a.routeType, new Date(d.departUtc));
      const aIdx = pattern.findIndex((p) => p.stopId === a.stopId);
      if (aIdx < 0) continue;
      for (let i = aIdx + 1; i < pattern.length; i++) {
        if (!isHub(pattern[i].stopId)) continue;
        hubArrivals.push({
          hubStopId: pattern[i].stopId,
          hubArriveUtc: pattern[i].arriveUtc,
          viaAccess: a, run1Ref: d.runRef, routeId1: d.routeId,
          routeName1: d.routeName, depart1Utc: d.departUtc,
        });
      }
    }
  }));

  if (hubArrivals.length > MAX_HUB_FANOUT) {
    hubArrivals.sort((x, y) => Date.parse(x.hubArriveUtc) - Date.parse(y.hubArriveUtc));
    hubArrivals.length = MAX_HUB_FANOUT;
  }
  if (hubArrivals.length === 0) return [];

  const tuples: K2Tuple[] = [];

  await Promise.all(hubArrivals.map(async (ha) => {
    const notBefore = new Date(Date.parse(ha.hubArriveUtc) + TRANSFER_BUFFER_MIN * 60_000);
    for (const rt of BIKEABLE_ROUTE_TYPES) {
      const hubDeps = await departuresFrom(ha.hubStopId, rt, notBefore, 60, s.deps);
      for (const hd of hubDeps) {
        if (hd.runRef === ha.run1Ref) continue;
        const pattern = await getPattern(s, hd.runRef, rt, new Date(hd.departUtc));
        const hIdx = pattern.findIndex((p) => p.stopId === ha.hubStopId);
        if (hIdx < 0) continue;
        for (let j = hIdx + 1; j < pattern.length; j++) {
          const eg = s.egressByStopId.get(pattern[j].stopId);
          if (!eg) continue;
          tuples.push({
            access: ha.viaAccess, egress: eg,
            hubStopId: ha.hubStopId,
            run1Ref: ha.run1Ref, routeId1: ha.routeId1, routeName1: ha.routeName1,
            depart1Utc: ha.depart1Utc, arrive1Utc: ha.hubArriveUtc,
            run2Ref: hd.runRef, routeId2: hd.routeId, routeName2: hd.routeName,
            depart2Utc: hd.departUtc, arrive2Utc: pattern[j].arriveUtc,
          });
        }
      }
    }
  }));

  const itineraries: Itinerary[] = [];
  for (const t of tuples) {
    if (s.req.arriveByUtc && Date.parse(t.arrive2Utc) > s.req.arriveByUtc.getTime()) continue;

    const bikeOut = await accessBikeRoute(s, t.access);
    const bikeIn  = await egressBikeRoute(s, t.egress);
    if (endsAfterDeadline(s, t.arrive2Utc, bikeIn.min)) continue;
    const bikeKm  = bikeOut.km + bikeIn.km;
    const bikeMin = bikeOut.min + bikeIn.min;
    const trainKm = haversineKm(t.access.coord, t.egress.coord);
    const train1Min = (Date.parse(t.arrive1Utc) - Date.parse(t.depart1Utc)) / 60_000;
    const train2Min = (Date.parse(t.arrive2Utc) - Date.parse(t.depart2Utc)) / 60_000;
    const trainMin = train1Min + train2Min;
    const transferDwellMin = (Date.parse(t.depart2Utc) - Date.parse(t.arrive1Utc)) / 60_000;
    const isArriveBy = !!s.req.arriveByUtc;
    const waitMin = isArriveBy
      ? 0
      : Math.max(0, (Date.parse(t.depart1Utc) - s.seedTime.getTime()) / 60_000 - bikeOut.min);
    const totalTimeMin = bikeMin + waitMin + trainMin + transferDwellMin;

    let bikeKmOnPath: number | null | undefined = undefined;
    let outEnrich: import('./external').ParsedGhRoute | null = null;
    let intoEnrich: import('./external').ParsedGhRoute | null = null;
    if (s.req.enrich) {
      const [o, i] = await Promise.all([accessEnrich(s, t.access), egressEnrich(s, t.egress)]);
      outEnrich = o; intoEnrich = i;
      if (o && i) bikeKmOnPath = o.kmOnPath + i.kmOnPath;
      else {
        bikeKmOnPath = null;
        if (!s.warnings.includes('gh-route unavailable; bike_km_on_path omitted')) {
          s.warnings.push('gh-route unavailable; bike_km_on_path omitted');
        }
      }
    }

    const ascendM = (outEnrich?.ascendM ?? 0) + (intoEnrich?.ascendM ?? 0);
    const descendM = (outEnrich?.descendM ?? 0) + (intoEnrich?.descendM ?? 0);
    const outGrade = (outEnrich?.maxSustainedGradePercent ?? 0)
      * (outEnrich?.maxSustainedGradeM ?? 0);
    const inGrade = (intoEnrich?.maxSustainedGradePercent ?? 0)
      * (intoEnrich?.maxSustainedGradeM ?? 0);
    const hardestEnrich = outGrade >= inGrade ? outEnrich : intoEnrich;
    const maxSustainedGradePercent = hardestEnrich?.maxSustainedGradePercent ?? 0;
    const maxSustainedGradeM = hardestEnrich?.maxSustainedGradeM ?? 0;
    const totalBikeKm = bikeOut.km + bikeIn.km;
    const flatFraction = totalBikeKm > 0
      ? ((outEnrich?.flatFraction ?? 0) * bikeOut.km + (intoEnrich?.flatFraction ?? 0) * bikeIn.km) / totalBikeKm
      : 0;
    const steepFraction = totalBikeKm > 0
      ? ((outEnrich?.steepFraction ?? 0) * bikeOut.km + (intoEnrich?.steepFraction ?? 0) * bikeIn.km) / totalBikeKm
      : 0;

    const hub = hubCoord(t.hubStopId);
    const hubLat = hub?.lat;
    const hubLon = hub?.lon;

    const legs: Leg[] = [
      { mode: 'bike', from: s.req.from, to: t.access.coord,
        km: bikeOut.km, min: bikeOut.min, geometry: bikeOut.geometry,
        kmOnPath: outEnrich?.kmOnPath,
        ascendM: outEnrich?.ascendM,
        descendM: outEnrich?.descendM,
        maxSustainedGradePercent: outEnrich?.maxSustainedGradePercent,
        maxSustainedGradeM: outEnrich?.maxSustainedGradeM,
        flatFraction: outEnrich?.flatFraction,
        steepFraction: outEnrich?.steepFraction },
      { mode: 'train', routeId: t.routeId1, routeType: t.access.routeType,
        routeName: t.routeName1,
        fromStopId: t.access.stopId, toStopId: t.hubStopId,
        fromStopName: t.access.stopName, toStopName: hubName(t.hubStopId),
        fromLat: t.access.coord.lat, fromLon: t.access.coord.lon,
        toLat: hubLat, toLon: hubLon,
        departUtc: t.depart1Utc, arriveUtc: t.arrive1Utc, runRef: t.run1Ref },
      { mode: 'train', routeId: t.routeId2, routeType: t.egress.routeType,
        routeName: t.routeName2,
        fromStopId: t.hubStopId, toStopId: t.egress.stopId,
        fromStopName: hubName(t.hubStopId), toStopName: t.egress.stopName,
        fromLat: hubLat, fromLon: hubLon,
        toLat: t.egress.coord.lat, toLon: t.egress.coord.lon,
        departUtc: t.depart2Utc, arriveUtc: t.arrive2Utc, runRef: t.run2Ref },
      { mode: 'bike', from: t.egress.coord, to: s.req.to,
        km: bikeIn.km, min: bikeIn.min, geometry: bikeIn.geometry,
        kmOnPath: intoEnrich?.kmOnPath,
        ascendM: intoEnrich?.ascendM,
        descendM: intoEnrich?.descendM,
        maxSustainedGradePercent: intoEnrich?.maxSustainedGradePercent,
        maxSustainedGradeM: intoEnrich?.maxSustainedGradeM,
        flatFraction: intoEnrich?.flatFraction,
        steepFraction: intoEnrich?.steepFraction },
    ];

    itineraries.push({
      labels: [], totalTimeMin, bikeKm, bikeMin, bikeKmOnPath,
      ascendM, descendM,
      maxSustainedGradePercent, maxSustainedGradeM,
      flatFraction, steepFraction,
      trainKm, trainMin, waitMin, transfers: 1, transferDwellMin, legs,
    });
  }
  return itineraries;
}

// ---------------------------------------------------------------------------
// Top-level dispatch
// ---------------------------------------------------------------------------

function hasFeasibleItineraries(items: Itinerary[]): boolean {
  return items.length > 0 && items.every((i) => !i.constraintsViolated);
}

export async function plan(req: PlanRequest, deps?: Partial<Deps>): Promise<PlanResult> {
  const resolved = { ...(await defaultDeps()), ...(deps ?? {}) };

  if (req.maxTransfers >= 2) {
    throw new Error('--max-transfers >= 2 not yet implemented in v1.2');
  }
  if (req.maxTransfers < 0) {
    throw new Error('--max-transfers must be >= 0');
  }
  if (req.departUtc && req.arriveByUtc) {
    throw new Error('--depart and --arrive-by are mutually exclusive');
  }

  if (req.mode === 'bike-only') {
    return planBikeOnly(req, resolved);
  }

  const seedTime: Date = req.departUtc
    ?? (req.arriveByUtc
      ? new Date(req.arriveByUtc.getTime() - MAX_PLAUSIBLE_TOTAL_MIN * 60_000)
      : new Date());

  const [access, egress] = await Promise.all([
    accessCandidates(req.from, req.maxBikeKm, BIKEABLE_ROUTE_TYPES, resolved, req.to),
    accessCandidates(req.to,   req.maxBikeKm, BIKEABLE_ROUTE_TYPES, resolved, req.from),
  ]);

  const warnings: string[] = [];

  if (access.length === 0 || egress.length === 0) {
    return { query: req, itineraries: [], warnings: ['no bikeable stops in range'] };
  }

  const state: SearchState = {
    req, deps: resolved, seedTime, access, egress,
    egressByStopId: new Map(egress.map((e) => [e.stopId, e])),
    accessRouteCache: new Map(),
    egressRouteCache: new Map(),
    accessEnrichCache: new Map(),
    egressEnrichCache: new Map(),
    warnings,
  };

  const k1Items = await planK1(state);
  const k1Labeled = labelAndSort(k1Items, req);

  let allItems: Itinerary[] = k1Labeled;

  if (req.maxTransfers >= 1 && !hasFeasibleItineraries(k1Labeled)) {
    const k2Items = await planK2Hubs(state);
    if (k2Items.length > 0) {
      const combined = [...k1Items, ...k2Items];
      allItems = labelAndSort(combined, req);
    }
  }

  if (allItems.length === 1 && allItems[0].constraintsViolated) {
    const v = allItems[0].constraintsViolated;
    if (v.includes('min_bike_km')) {
      warnings.push(`no itinerary met --min-bike-km=${req.minBikeKm}; showing best near-miss (bike_km=${allItems[0].bikeKm.toFixed(1)})`);
    }
    if (v.includes('max_bike_km')) {
      warnings.push(`no itinerary met --max-bike-km=${req.maxBikeKm}; showing best near-miss (bike_km=${allItems[0].bikeKm.toFixed(1)})`);
    }
    if (v.includes('min_on_path_fraction')) {
      const actual = allItems[0].bikeKm > 0 && typeof allItems[0].bikeKmOnPath === 'number'
        ? allItems[0].bikeKmOnPath / allItems[0].bikeKm : 0;
      warnings.push(`no itinerary met --min-on-path-fraction=${req.minOnPathFraction}; showing best near-miss (on_path=${(actual * 100).toFixed(0)}%)`);
    }
  }

  return {
    query: req,
    itineraries: allItems,
    ...(warnings.length ? { warnings } : {}),
  };
}
