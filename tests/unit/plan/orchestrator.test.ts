import { describe, it, expect, vi, beforeEach } from 'vitest';
import { plan } from '../../../src/plan/orchestrator';
import { clearPatternCache } from '../../../src/plan/pattern_cache';

// The pattern cache is process-level by design (see pattern_cache.ts), so it
// outlives a single test. Without this reset, whichever test ran first would
// silently serve every later one.
beforeEach(() => clearPatternCache());
import type { PlanRequest } from '../../../src/plan/types';

function makeReq(over: Partial<PlanRequest> = {}): PlanRequest {
  return {
    from: { lat: -37.78, lon: 144.96 },
    to:   { lat: -38.14, lon: 145.12 },
    departUtc: new Date('2026-05-16T22:00:00Z'),
    minBikeKm: 0, maxBikeKm: 15, maxTransfers: 0, enrich: false,
    preferBikePath: false, hillWeight: 0, goal: 'commute', mode: 'bike-train',
    ...over,
  };
}

// A fake ptv() that responds based on URL prefix
function fakePtvFactory(arriveLastStopUtc = '2026-05-16T23:10:00Z'): {
  ptv: (path: string, params?: Record<string, unknown>) => Promise<unknown>;
} {
  const ptv = vi.fn(async (path: string) => {
    if (path.startsWith('/v3/stops/location/-37.78,144.96')) {
      return {
        stops: [{
          stop_id: 1071, stop_name: 'Brunswick', route_type: 0,
          stop_latitude: -37.77, stop_longitude: 144.96,
          routes: [{ route_id: 6, route_type: 0 }],
        }],
      };
    }
    if (path.startsWith('/v3/stops/location/-38.14,145.12')) {
      return {
        stops: [{
          stop_id: 1162, stop_name: 'Frankston', route_type: 0,
          stop_latitude: -38.14, stop_longitude: 145.12,
          routes: [{ route_id: 6, route_type: 0 }],
        }],
      };
    }
    if (path.startsWith('/v3/departures/route_type/0/stop/1071')) {
      return {
        departures: [{
          route_id: 6, run_ref: 'R1', stop_id: 1071,
          scheduled_departure_utc: '2026-05-16T22:20:00Z',
          estimated_departure_utc: null,
        }],
        routes: { 6: { route_id: 6, route_name: 'Frankston' } },
      };
    }
    if (path.startsWith('/v3/pattern/run/R1/route_type/0')) {
      return {
        departures: [
          { stop_id: 1071, scheduled_departure_utc: '2026-05-16T22:20:00Z', estimated_departure_utc: null },
          { stop_id: 1162, scheduled_departure_utc: arriveLastStopUtc, estimated_departure_utc: null },
        ],
      };
    }
    return { stops: [], departures: [] };
  });
  return { ptv };
}

function k2PtvFactory(arriveLastStopUtc = '2026-05-17T23:10:00Z'): {
  ptv: (path: string, params?: Record<string, unknown>) => Promise<unknown>;
} {
  // Scenario: Rosanna(2011) → Flinders Street(1071) → Dandenong(1049).
  // Route 7 (Hurstbridge): Rosanna → Flinders Street
  // Route 11 (Cranbourne):  Flinders Street → Dandenong
  const ROSANNA = { lat: -37.7390, lon: 145.0682 };
  const DANDY   = { lat: -37.9871, lon: 145.2113 };
  const ptv = vi.fn(async (path: string) => {
    if (path.includes(`/v3/stops/location/${ROSANNA.lat},${ROSANNA.lon}`)) {
      return { stops: [{
        stop_id: 2011, stop_name: 'Rosanna', route_type: 0,
        stop_latitude: -37.7395, stop_longitude: 145.068,
        routes: [{ route_id: 7, route_type: 0 }],
      }] };
    }
    if (path.includes(`/v3/stops/location/${DANDY.lat},${DANDY.lon}`)) {
      return { stops: [{
        stop_id: 1049, stop_name: 'Dandenong', route_type: 0,
        stop_latitude: -37.988, stop_longitude: 145.212,
        routes: [{ route_id: 11, route_type: 0 }],
      }] };
    }
    if (path.startsWith('/v3/departures/route_type/0/stop/2011')) {
      return {
        departures: [{
          route_id: 7, run_ref: 'RUN1', stop_id: 2011,
          scheduled_departure_utc: '2026-05-17T22:00:00Z',
          estimated_departure_utc: null,
        }],
        routes: { 7: { route_id: 7, route_name: 'Hurstbridge' } },
      };
    }
    if (path.startsWith('/v3/pattern/run/RUN1/route_type/0')) {
      return {
        departures: [
          { stop_id: 2011, scheduled_departure_utc: '2026-05-17T22:00:00Z', estimated_departure_utc: null },
          { stop_id: 1071, scheduled_departure_utc: '2026-05-17T22:25:00Z', estimated_departure_utc: null },
        ],
      };
    }
    if (path.startsWith('/v3/departures/route_type/0/stop/1071')) {
      return {
        departures: [{
          route_id: 11, run_ref: 'RUN2', stop_id: 1071,
          scheduled_departure_utc: '2026-05-17T22:35:00Z',
          estimated_departure_utc: null,
        }],
        routes: { 11: { route_id: 11, route_name: 'Cranbourne' } },
      };
    }
    if (path.startsWith('/v3/pattern/run/RUN2/route_type/0')) {
      return {
        departures: [
          { stop_id: 1071, scheduled_departure_utc: '2026-05-17T22:35:00Z', estimated_departure_utc: null },
          { stop_id: 1049, scheduled_departure_utc: arriveLastStopUtc, estimated_departure_utc: null },
        ],
      };
    }
    return { stops: [], departures: [] };
  });
  return { ptv };
}

const k2External = {
  osrmTable: vi.fn(async (_p: string, _s: never, dests: unknown[]) => ({
    durations: dests.map(() => 300),
    distances: dests.map(() => 1500),
  })),
  osrmRoute: vi.fn(async () => ({ km: 1.5, min: 5, geometry: null })),
  ghRouteBike: vi.fn(async () => null),
  ghRouteCustom: vi.fn(async () => null),
};

const fakeExternal = {
  osrmTable: vi.fn(async (_p: string, _s: never, dests: unknown[]) => ({
    durations: dests.map(() => 600),
    distances: dests.map(() => 3000),
  })),
  osrmRoute: vi.fn(async () => ({ km: 3, min: 10, geometry: null })),
  ghRouteBike: vi.fn(async () => null),
  ghRouteCustom: vi.fn(async () => null),
};

describe('plan() — happy path', () => {
  it('returns one itinerary for a single train segment', async () => {
    const { ptv } = fakePtvFactory();
    const out = await plan(makeReq(), { ptv, external: fakeExternal as never });
    expect(out.itineraries).toHaveLength(1);
    const it = out.itineraries[0];
    expect(it.legs).toHaveLength(3);
    expect(it.legs[0].mode).toBe('bike');
    expect(it.legs[1].mode).toBe('train');
    expect(it.legs[2].mode).toBe('bike');
    expect(it.labels).toContain('fastest');
    const trainLeg = it.legs[1];
    if (trainLeg.mode === 'train') {
      expect(trainLeg.routeName).toBe('Frankston');
      expect(typeof trainLeg.fromLat).toBe('number');
      expect(typeof trainLeg.fromLon).toBe('number');
      expect(typeof trainLeg.toLat).toBe('number');
      expect(typeof trainLeg.toLon).toBe('number');
    }
  });

  it('--max-transfers >= 2 not yet implemented in v1.2', async () => {
    const { ptv } = fakePtvFactory();
    await expect(
      plan(makeReq({ maxTransfers: 2 }), { ptv, external: fakeExternal as never }),
    ).rejects.toThrow(/not yet implemented in v1\.2/);
  });

  it('infeasible: returns near-miss when minBikeKm exceeds available', async () => {
    const { ptv } = fakePtvFactory();
    const out = await plan(
      makeReq({ minBikeKm: 50 }),
      { ptv, external: fakeExternal as never },
    );
    expect(out.itineraries).toHaveLength(1);
    expect(out.itineraries[0].constraintsViolated).toContain('min_bike_km');
    expect(out.warnings?.[0]).toMatch(/min-bike-km/);
  });

  it('--arrive-by: waitMin is 0, totalTimeMin is bikeOut + train + bikeIn', async () => {
    const { ptv } = fakePtvFactory();
    const out = await plan(
      makeReq({
        departUtc: undefined,
        arriveByUtc: new Date('2026-05-17T01:00:00Z'),
      }),
      { ptv, external: fakeExternal as never },
    );
    expect(out.itineraries).toHaveLength(1);
    const it = out.itineraries[0];
    expect(it.waitMin).toBe(0);
    // bikeOut.min + bikeIn.min = 10 + 10 = 20; train run is 22:20→23:10 = 50 min.
    expect(it.totalTimeMin).toBeCloseTo(70, 5);
  });

  // The deadline is for being at the destination, so the ride after the last train counts.
  // Deadline 01:00Z; the ride from the last station takes 10 minutes (fakeExternal). The train's
  // arrival at that station is what varies. (The deadline itself stays put: an arrive-by search
  // only looks at trains leaving in a fixed window before it.)
  describe('--arrive-by counts the ride after the last train', () => {
    const DEADLINE = new Date('2026-05-17T01:00:00Z');
    const trainArriving = (iso: string) => plan(
      makeReq({ departUtc: undefined, arriveByUtc: DEADLINE }),
      { ptv: fakePtvFactory(iso).ptv, external: fakeExternal as never },
    );

    it('drops a trip whose train is in time but whose last ride ends after the deadline', async () => {
      // Train in at 00:55, at the destination 01:05.
      expect((await trainArriving('2026-05-17T00:55:00Z')).itineraries).toEqual([]);
    });

    it('drops a trip that ends one minute late', async () => {
      expect((await trainArriving('2026-05-17T00:51:00Z')).itineraries).toEqual([]);
    });

    it('keeps a trip that ends exactly at the deadline', async () => {
      const out = await trainArriving('2026-05-17T00:50:00Z');
      expect(out.itineraries).toHaveLength(1);
      expect(out.itineraries[0].transfers).toBe(0);
    });

    it('still drops a trip whose train itself is late', async () => {
      expect((await trainArriving('2026-05-17T01:05:00Z')).itineraries).toEqual([]);
    });

    // Two trains; the ride from Dandenong takes 5 minutes (k2External). Deadline 00:55Z.
    const secondTrainArriving = (iso: string) => plan(
      {
        from: { lat: -37.7390, lon: 145.0682 },
        to:   { lat: -37.9871, lon: 145.2113 },
        arriveByUtc: new Date('2026-05-18T00:55:00Z'),
        minBikeKm: 0, maxBikeKm: 10, maxTransfers: 1, enrich: false,
        preferBikePath: false, hillWeight: 0, goal: 'commute', mode: 'bike-train',
      },
      { ptv: k2PtvFactory(iso).ptv, external: k2External as never },
    );

    // Two tests, not one: a run's stop pattern is cached for the process and cleared between
    // tests, so a second plan() in the same test would be served the first one's arrival time.
    it('drops a trip with a change of trains whose last ride ends after the deadline', async () => {
      // In at 00:53, at the destination 00:58.
      expect((await secondTrainArriving('2026-05-18T00:53:00Z')).itineraries).toEqual([]);
    });

    it('keeps a trip with a change of trains that ends exactly at the deadline', async () => {
      // In at 00:50, at the destination 00:55.
      const kept = await secondTrainArriving('2026-05-18T00:50:00Z');
      expect(kept.itineraries).toHaveLength(1);
      expect(kept.itineraries[0].transfers).toBe(1);
    });
  });

  it('K=2 fallback: returns itinerary with transfers=1 and 4 legs when K=1 has no shared route', async () => {
    const { ptv } = k2PtvFactory();
    const out = await plan(
      {
        from: { lat: -37.7390, lon: 145.0682 },
        to:   { lat: -37.9871, lon: 145.2113 },
        departUtc: new Date('2026-05-17T21:30:00Z'),
        minBikeKm: 0, maxBikeKm: 10, maxTransfers: 1, enrich: false,
        preferBikePath: false, goal: 'commute', mode: 'bike-train',
      },
      { ptv, external: k2External as never },
    );
    expect(out.itineraries).toHaveLength(1);
    const it = out.itineraries[0];
    expect(it.transfers).toBe(1);
    expect(it.legs).toHaveLength(4);
    expect(it.legs[0].mode).toBe('bike');
    expect(it.legs[1].mode).toBe('train');
    expect(it.legs[2].mode).toBe('train');
    expect(it.legs[3].mode).toBe('bike');
    const l1 = it.legs[1];
    const l2 = it.legs[2];
    if (l1.mode === 'train' && l2.mode === 'train') {
      expect(l1.toStopId).toBe(l2.fromStopId);
      // Hub name is populated for the transfer point (Flinders Street, stop_id 1071)
      expect(l1.toStopName).toBe('Flinders Street Station');
      expect(l2.fromStopName).toBe('Flinders Street Station');
      expect(typeof l1.toLat).toBe('number');
      expect(typeof l1.toLon).toBe('number');
      expect(l2.fromLat).toBe(l1.toLat);
      expect(l2.fromLon).toBe(l1.toLon);
    }
  });

  it('K=1 result is preferred when it has feasible itineraries (no K=2 fallback)', async () => {
    const { ptv } = fakePtvFactory();
    const out = await plan(makeReq({ maxTransfers: 1 }), { ptv, external: fakeExternal as never });
    expect(out.itineraries).toHaveLength(1);
    expect(out.itineraries[0].transfers).toBe(0);
    expect(out.itineraries[0].legs).toHaveLength(3);
  });

  it('--max-transfers=0 forces K=1 only (no fallback even when K=2 would succeed)', async () => {
    const { ptv } = k2PtvFactory();
    const out = await plan(
      {
        from: { lat: -37.7390, lon: 145.0682 },
        to:   { lat: -37.9871, lon: 145.2113 },
        departUtc: new Date('2026-05-17T21:30:00Z'),
        minBikeKm: 0, maxBikeKm: 10, maxTransfers: 0, enrich: false,
        preferBikePath: false, goal: 'commute', mode: 'bike-train',
      },
      { ptv, external: k2External as never },
    );
    expect(out.itineraries).toHaveLength(0);
  });

  it('K=2: totalTimeMin includes transferDwellMin and the field is populated', async () => {
    const { ptv } = k2PtvFactory();
    const out = await plan(
      {
        from: { lat: -37.7390, lon: 145.0682 },
        to:   { lat: -37.9871, lon: 145.2113 },
        departUtc: new Date('2026-05-17T21:30:00Z'),
        minBikeKm: 0, maxBikeKm: 10, maxTransfers: 1, enrich: false,
        preferBikePath: false, goal: 'commute', mode: 'bike-train',
      },
      { ptv, external: k2External as never },
    );
    expect(out.itineraries).toHaveLength(1);
    const it = out.itineraries[0];
    // k2PtvFactory: RUN1 arrives FSS 22:25; RUN2 departs FSS 22:35. Dwell = 10 min.
    expect(it.transferDwellMin).toBe(10);
    // train1 = 25 min (22:00→22:25), dwell = 10, train2 = 35 min (22:35→23:10)
    // bike = 2 × 5 = 10 min, wait = (22:00 - 21:30) - 5 = 25 min
    // total = 10 + 25 + 25 + 10 + 35 = 105 min
    expect(it.totalTimeMin).toBeCloseTo(105);
  });

  it('memoizes osrmRoute calls by stop id (no redundant calls across tuples)', async () => {
    // PTV stub: TWO departures from stop 1071, both reaching stop 1162.
    const ptv = vi.fn(async (path: string) => {
      if (path.startsWith('/v3/stops/location/-37.78,144.96')) {
        return {
          stops: [{
            stop_id: 1071, stop_name: 'Brunswick', route_type: 0,
            stop_latitude: -37.77, stop_longitude: 144.96,
            routes: [{ route_id: 6, route_type: 0 }],
          }],
        };
      }
      if (path.startsWith('/v3/stops/location/-38.14,145.12')) {
        return {
          stops: [{
            stop_id: 1162, stop_name: 'Frankston', route_type: 0,
            stop_latitude: -38.14, stop_longitude: 145.12,
            routes: [{ route_id: 6, route_type: 0 }],
          }],
        };
      }
      if (path.startsWith('/v3/departures/route_type/0/stop/1071')) {
        return {
          departures: [
            { route_id: 6, run_ref: 'R1', stop_id: 1071,
              scheduled_departure_utc: '2026-05-16T22:20:00Z', estimated_departure_utc: null },
            { route_id: 6, run_ref: 'R2', stop_id: 1071,
              scheduled_departure_utc: '2026-05-16T22:40:00Z', estimated_departure_utc: null },
          ],
        };
      }
      if (path.startsWith('/v3/pattern/run/R1/route_type/0')
        || path.startsWith('/v3/pattern/run/R2/route_type/0')) {
        return {
          departures: [
            { stop_id: 1071, scheduled_departure_utc: '2026-05-16T22:20:00Z', estimated_departure_utc: null },
            { stop_id: 1162, scheduled_departure_utc: '2026-05-16T23:10:00Z', estimated_departure_utc: null },
          ],
        };
      }
      return { stops: [], departures: [] };
    });

    const osrmRouteSpy = vi.fn(async () => ({ km: 3, min: 10, geometry: null }));
    const memoExternal = {
      osrmTable: vi.fn(async (_p: string, _s: never, dests: unknown[]) => ({
        durations: dests.map(() => 600), distances: dests.map(() => 3000),
      })),
      osrmRoute: osrmRouteSpy,
      ghRouteBike: vi.fn(async () => null),
      ghRouteCustom: vi.fn(async () => null),
    };

    const out = await plan(makeReq(), { ptv, external: memoExternal as never });
    expect(out.itineraries.length).toBeGreaterThanOrEqual(2);
    // With memoization: 1 call for (origin → 1071), 1 call for (1162 → dest) = 2 total.
    // Without: 2 tuples × 2 calls = 4.
    expect(osrmRouteSpy).toHaveBeenCalledTimes(2);
  });

  it('--goal day-ride calls ghRouteCustom instead of osrmRoute for bike legs', async () => {
    const { ptv } = fakePtvFactory();
    const customSpy = vi.fn(async () => ({
      km: 3, min: 10, kmOnPath: 1.5,
      ascendM: 20, descendM: 15,
      maxSustainedGradePercent: 5, maxSustainedGradeM: 100,
      flatFraction: 0.7, steepFraction: 0.05,
      geometry: null,
    }));
    const osrmSpy = vi.fn(async () => ({ km: 3, min: 10, geometry: null }));
    const ext = {
      osrmTable: vi.fn(async (_p: string, _s: never, dests: unknown[]) => ({
        durations: dests.map(() => 600), distances: dests.map(() => 3000),
      })),
      osrmRoute: osrmSpy,
      ghRouteBike: vi.fn(async () => null),
      ghRouteCustom: customSpy,
    };
    await plan(makeReq({ goal: 'day-ride' }), { ptv, external: ext as never });
    expect(customSpy).toHaveBeenCalled();
    expect(osrmSpy).not.toHaveBeenCalled();
  });

  it('--goal day-ride falls back to osrmRoute when ghRouteCustom returns null', async () => {
    const { ptv } = fakePtvFactory();
    const osrmSpy = vi.fn(async () => ({ km: 3, min: 10, geometry: null }));
    const ext = {
      osrmTable: vi.fn(async (_p: string, _s: never, dests: unknown[]) => ({
        durations: dests.map(() => 600), distances: dests.map(() => 3000),
      })),
      osrmRoute: osrmSpy,
      ghRouteBike: vi.fn(async () => null),
      ghRouteCustom: vi.fn(async () => null),
    };
    const out = await plan(makeReq({ goal: 'day-ride' }), { ptv, external: ext as never });
    expect(out.itineraries.length).toBeGreaterThan(0);
    expect(osrmSpy).toHaveBeenCalled();
  });

  it('--mode bike-only returns single bike leg without transit calls', async () => {
    const ptvSpy = vi.fn(async () => ({ stops: [], departures: [] }));
    const ext = {
      osrmTable: vi.fn(async () => ({ durations: [], distances: [] })),
      osrmRoute: vi.fn(async () => ({ km: 5, min: 20, geometry: null })),
      ghRouteBike: vi.fn(async () => null),
      ghRouteCustom: vi.fn(async () => null),
    };
    const out = await plan(
      makeReq({ mode: 'bike-only', maxBikeKm: 20, maxTransfers: 0 }),
      { ptv: ptvSpy, external: ext as never },
    );
    expect(out.itineraries).toHaveLength(1);
    const it = out.itineraries[0];
    expect(it.legs).toHaveLength(1);
    expect(it.legs[0].mode).toBe('bike');
    expect(it.transfers).toBe(0);
    expect(ptvSpy).not.toHaveBeenCalled();
  });

  it('--mode bike-only over maxBikeKm returns near-miss', async () => {
    const ext = {
      osrmTable: vi.fn(async () => ({ durations: [], distances: [] })),
      osrmRoute: vi.fn(async () => ({ km: 50, min: 180, geometry: null })),
      ghRouteBike: vi.fn(async () => null),
      ghRouteCustom: vi.fn(async () => null),
    };
    const out = await plan(
      makeReq({ mode: 'bike-only', maxBikeKm: 20, maxTransfers: 0 }),
      { ptv: vi.fn(async () => ({})), external: ext as never },
    );
    expect(out.itineraries[0].constraintsViolated).toContain('max_bike_km');
    expect(out.warnings?.length).toBeGreaterThan(0);
  });

  it('--mode bike-only + --max-transfers > 0 is rejected', async () => {
    await expect(
      plan(makeReq({ mode: 'bike-only', maxTransfers: 1 }), {
        ptv: vi.fn(async () => ({})),
        external: { osrmTable: vi.fn(), osrmRoute: vi.fn(),
                    ghRouteBike: vi.fn(), ghRouteCustom: vi.fn() } as never,
      }),
    ).rejects.toThrow(/bike-only.*max-transfers/);
  });

  it('--goal max-path calls ghRouteCustom with MAX_PATH_CUSTOM_MODEL', async () => {
    const { ptv } = fakePtvFactory();
    const customSpy = vi.fn(async () => ({
      km: 3, min: 12, kmOnPath: 2.9,
      ascendM: 25, descendM: 20,
      maxSustainedGradePercent: 4, maxSustainedGradeM: 80,
      flatFraction: 0.85, steepFraction: 0.03,
      geometry: null,
    }));
    const ext = {
      osrmTable: vi.fn(async (_p: string, _s: never, dests: unknown[]) => ({
        durations: dests.map(() => 600), distances: dests.map(() => 3000),
      })),
      osrmRoute: vi.fn(async () => ({ km: 3, min: 10, geometry: null })),
      ghRouteBike: vi.fn(async () => null),
      ghRouteCustom: customSpy,
    };
    await plan(makeReq({ goal: 'max-path' }), { ptv, external: ext as never });
    expect(customSpy).toHaveBeenCalled();
    // Verify the third argument (the custom model) has distance_influence: 10
    const lastCall = customSpy.mock.calls[customSpy.mock.calls.length - 1];
    expect(lastCall[2].distance_influence).toBe(10);
  });

  it('--goal max-path falls back to osrmRoute when ghRouteCustom returns null', async () => {
    const { ptv } = fakePtvFactory();
    const osrmSpy = vi.fn(async () => ({ km: 3, min: 10, geometry: null }));
    const ext = {
      osrmTable: vi.fn(async (_p: string, _s: never, dests: unknown[]) => ({
        durations: dests.map(() => 600), distances: dests.map(() => 3000),
      })),
      osrmRoute: osrmSpy,
      ghRouteBike: vi.fn(async () => null),
      ghRouteCustom: vi.fn(async () => null),
    };
    const out = await plan(makeReq({ goal: 'max-path' }), { ptv, external: ext as never });
    expect(out.itineraries.length).toBeGreaterThan(0);
    expect(osrmSpy).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// ptv-kra: one plan() fires ~167 calls at /v3/pattern, which trips PTV's
// per-endpoint throttle. Two defences: survive a pattern failure, and stop
// re-fetching the same run on every request.
// ---------------------------------------------------------------------------

describe('pattern failures degrade instead of killing the plan', () => {
  it('still returns itineraries when every /v3/pattern call is throttled', async () => {
    const { ptv } = fakePtvFactory();
    const throttled = vi.fn(async (path: string, params?: Record<string, unknown>) => {
      if (path.startsWith('/v3/pattern/')) {
        throw new Error(JSON.stringify({
          error: `403 ${path}`,
          message: 'Forbidden (403): Throttling limit reached for this service.',
        }));
      }
      return ptv(path, params);
    });

    // Must resolve, not reject. A throttled detail call is not a reason to
    // fail the whole trip — the bike legs and the search are still valid.
    const out = await plan(makeReq(), { ptv: throttled, external: fakeExternal as never });
    expect(Array.isArray(out.itineraries)).toBe(true);
  });

  it('says so in warnings, so a thin result is explainable', async () => {
    const { ptv } = fakePtvFactory();
    const throttled = vi.fn(async (path: string, params?: Record<string, unknown>) => {
      if (path.startsWith('/v3/pattern/')) throw new Error('Throttling limit reached');
      return ptv(path, params);
    });

    // Degrading quietly is how you turn "PTV is throttling us" into "the
    // planner found nothing", which is the harder bug to diagnose — and the
    // same trap as a geocoder confidently returning the wrong suburb.
    const out = await plan(makeReq(), { ptv: throttled, external: fakeExternal as never });
    expect(out.warnings?.join(' ')).toMatch(/pattern/i);
  });

  it('does not warn when nothing was dropped', async () => {
    const { ptv } = fakePtvFactory();
    const out = await plan(makeReq(), { ptv, external: fakeExternal as never });
    expect(out.warnings?.join(' ') ?? '').not.toMatch(/pattern/i);
  });

  it('a pattern failure does not prevent other candidates from being used', async () => {
    const { ptv } = fakePtvFactory();
    let seen = 0;
    const flaky = vi.fn(async (path: string, params?: Record<string, unknown>) => {
      if (path.startsWith('/v3/pattern/')) {
        seen += 1;
        if (seen === 1) throw new Error(JSON.stringify({ error: '403', message: 'Throttling limit reached' }));
      }
      return ptv(path, params);
    });
    const out = await plan(makeReq(), { ptv: flaky, external: fakeExternal as never });
    expect(Array.isArray(out.itineraries)).toBe(true);
  });
});

describe('pattern results are cached across plan() calls', () => {
  it('does not re-fetch the same run+day on a second plan', async () => {
    const { ptv } = fakePtvFactory();
    const count = () => ptv.mock.calls.filter((c) => String(c[0]).startsWith('/v3/pattern/')).length;

    await plan(makeReq(), { ptv, external: fakeExternal as never });
    const afterFirst = count();
    expect(afterFirst).toBeGreaterThan(0);

    await plan(makeReq(), { ptv, external: fakeExternal as never });
    expect(count()).toBe(afterFirst); // second run served entirely from cache
  });
});
