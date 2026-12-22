import { z } from 'zod';
import type { ChatCtx } from '../types';
import type { Itinerary, Leg, PlanRequest, PlanResult } from '../../plan/types';
import { parseTime } from '../../plan/parse_time';

// Melbourne wall-clock for a UTC ISO string, e.g. "06:18 (Sun)".
const MELB_TIME = new Intl.DateTimeFormat('en-AU', {
  hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Australia/Melbourne',
});
const MELB_DAY = new Intl.DateTimeFormat('en-AU', {
  weekday: 'short', timeZone: 'Australia/Melbourne',
});
function melbLocal(iso: string): string {
  try {
    const d = new Date(iso);
    return `${MELB_TIME.format(d)} (${MELB_DAY.format(d)})`;
  } catch {
    return iso;
  }
}

function summarizeLeg(leg: Leg) {
  if (leg.mode === 'bike') {
    return {
      mode: 'bike' as const,
      km: leg.km,
      min: Math.round(leg.min),
      kmOnPath: leg.kmOnPath ?? undefined,
      ascendM: leg.ascendM,
      descendM: leg.descendM,
    };
  }
  return {
    mode: 'train' as const,
    route: leg.routeName,
    fromStop: leg.fromStopName,
    toStop: leg.toStopName,
    departLocal: melbLocal(leg.departUtc),
    arriveLocal: melbLocal(leg.arriveUtc),
    runRef: leg.runRef,
  };
}

const zLatLon = z.object({ lat: z.number(), lon: z.number() });

export const zPlanArgs = z.object({
  from: zLatLon,
  to: zLatLon,
  depart: z.string().optional(),
  arriveBy: z.string().optional(),
  mode: z.enum(['bike-train', 'bike-only']).default('bike-train'),
  goal: z.enum(['commute', 'day-ride', 'max-path']).default('commute'),
  maxTransfers: z.number().int().min(0).max(1).default(1),
  minBikeKm: z.number().min(0).optional(),
  maxBikeKm: z.number().min(0).optional(),
  preferBikePath: z.boolean().optional(),
  hillWeight: z.number().optional(),
  minOnPathFraction: z.number().min(0).max(1).optional(),
});
export type PlanArgs = z.infer<typeof zPlanArgs>;

export type PlanFn = (req: PlanRequest) => Promise<PlanResult>;

const PALETTE = ['#e6194b', '#3cb44b', '#4363d8', '#f58231', '#911eb4', '#008080'];
let paletteCursor = 0;
function nextColor(): string {
  const c = PALETTE[paletteCursor % PALETTE.length];
  paletteCursor++;
  return c;
}

function buildRequest(a: PlanArgs): PlanRequest {
  const mode = a.mode;
  // bike-only forbids maxTransfers > 0 (orchestrator invariant)
  const maxTransfers = mode === 'bike-only' ? 0 : a.maxTransfers;
  return {
    from: a.from, to: a.to,
    departUtc: parseTime(a.depart),
    arriveByUtc: parseTime(a.arriveBy),
    minBikeKm: a.minBikeKm ?? 0,
    maxBikeKm: a.maxBikeKm ?? 40,
    maxTransfers,
    enrich: true,
    preferBikePath: a.preferBikePath ?? false,
    hillWeight: a.hillWeight ?? 0,
    goal: a.goal,
    mode,
    minOnPathFraction: a.minOnPathFraction,
  };
}

// The clock times of a trip that has a train in it, in Melbourne local time. The trains fix the
// clock; the rides before the first train and after the last one are added on at each end.
// A bike-only trip has none: the planner routes it but does not time it.
//
// These used to be two fields, tripDepartLocal and tripArriveLocal, that held the first train's
// departure and the last train's arrival. The model quoted them as the trip's own times, an hour
// early for a trip ending in a 59 minute ride (ptv-4ml). Each field is now named for the place
// it is a time at, and the two ends of the trip are given outright so nothing has to be added up.
function tripWindow(it: Itinerary) {
  const firstTrain = it.legs.findIndex((l) => l.mode === 'train');
  if (firstTrain < 0) return {};
  let lastTrain = firstTrain;
  it.legs.forEach((l, i) => { if (l.mode === 'train') lastTrain = i; });
  const first = it.legs[firstTrain] as Extract<Leg, { mode: 'train' }>;
  const last = it.legs[lastTrain] as Extract<Leg, { mode: 'train' }>;

  // Whole minutes per ride, as summarizeLeg shows them, so a sum done from the legs agrees.
  const rideMin = (legs: Leg[]) => legs.reduce((sum, l) => sum + (l.mode === 'bike' ? Math.round(l.min) : 0), 0);
  const shifted = (iso: string, minutes: number) => new Date(Date.parse(iso) + minutes * 60_000).toISOString();

  return {
    // Latest time to leave the origin and still make the first train.
    leaveOriginByLocal: melbLocal(shifted(first.departUtc, -rideMin(it.legs.slice(0, firstTrain)))),
    firstTrainDepartLocal: melbLocal(first.departUtc),
    lastTrainArriveLocal: melbLocal(last.arriveUtc),
    // Time at the destination: the last train's arrival plus the ride from its station.
    arriveDestinationLocal: melbLocal(shifted(last.arriveUtc, rideMin(it.legs.slice(lastTrain + 1)))),
  };
}

function summarize(it: Itinerary) {

  return {
    label: it.labels[0],
    totalTimeMin: Math.round(it.totalTimeMin),
    bikeKm: it.bikeKm,
    bikeMin: Math.round(it.bikeMin),
    trainKm: it.trainKm,
    trainMin: Math.round(it.trainMin),
    waitMin: Math.round(it.waitMin),
    transferDwellMin: it.transferDwellMin != null ? Math.round(it.transferDwellMin) : undefined,
    transfers: it.transfers,
    bikeKmOnPath: it.bikeKmOnPath ?? undefined,
    // Trip window (Melbourne local time), if any train legs exist.
    ...tripWindow(it),
    // Per-leg breakdown so you can quote exact route + departure/arrival times.
    legs: it.legs.map(summarizeLeg),
    // Elevation analytics aggregated across all bike legs (from GraphHopper).
    ascendM: it.ascendM,
    descendM: it.descendM,
    maxSustainedGradePercent: it.maxSustainedGradePercent,
    maxSustainedGradeM: it.maxSustainedGradeM,
    flatFraction: it.flatFraction,
    steepFraction: it.steepFraction,
  };
}

// labelAndSort returns every feasible dedup'd itinerary, but only the top 2-3
// receive labels ('fastest', 'recommended', 'most-bike'). The rest are candidate
// leftovers the orchestrator considered. For the chat UI we only want labeled
// finalists — anything else clutters the map.
function selectFinalists(its: Itinerary[]): Itinerary[] {
  return its.filter((it) => Array.isArray(it.labels) && it.labels.length > 0);
}

export function makePlanTool(
  ctx: ChatCtx,
  planFn: PlanFn,
  genId: () => string = () => `p-${Math.random().toString(36).slice(2, 10)}`,
) {
  return {
    name: 'plan' as const,
    description:
      'Plan a bike+train (or bike-only) trip between two coordinates in Melbourne. ' +
      'Backed by the live PTV Timetable API + GraphHopper bike routing. ' +
      'Returns 1-3 labeled finalist routes per call ("fastest", "recommended", ' +
      '"most-bike"), each with a per-leg breakdown including real train departure ' +
      'and arrival times in Melbourne local. Call multiple times to compare goals ' +
      'or modes.\n\n' +
      'A route with a train also gives the whole trip\'s times: leaveOriginByLocal ' +
      '(latest time to leave the origin and make the first train) and ' +
      'arriveDestinationLocal (time at the destination, after the last ride). ' +
      'firstTrainDepartLocal and lastTrainArriveLocal are times at stations.\n\n' +
      'Time arguments (`depart`, `arriveBy`):\n' +
      '- "HH:MM" — interpreted as TODAY in Melbourne local. Use this only when the ' +
      '  user is asking about today.\n' +
      '- Full ISO8601 with timezone offset, e.g. "2026-05-25T07:00:00+10:00" — use ' +
      '  for any other day. Australia/Melbourne is +10:00 (AEST) or +11:00 (AEDT).\n' +
      'For arrive-by queries, every route returned reaches the destination by the ' +
      'deadline, but it is not the latest such trip: the planner only looks at trains ' +
      'leaving two to three hours before the deadline, so a route can arrive well ' +
      'before it. Say when it arrives; do not call it the latest option.',
    schema: zPlanArgs,
    handler: async (args: PlanArgs) => {
      const result = await planFn(buildRequest(args));
      const finalists = selectFinalists(result.itineraries);
      if (finalists.length === 0) {
        return result.itineraries.length === 0
          ? { ok: false as const, error: 'No itineraries found' }
          : { ok: false as const, error: 'No feasible itinerary matched the constraints' };
      }
      const summaries = finalists.map((it) => {
        const id = genId();
        ctx.emit({
          type: 'path_add',
          pathId: id,
          label: it.labels[0],
          color: nextColor(),
          itinerary: it,
        });
        return summarize(it);
      });
      return { ok: true as const, itineraryCount: finalists.length, summaries };
    },
  };
}
