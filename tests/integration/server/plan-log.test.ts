// PRD N5 (ptv-7ux): the server logs each plan request: its params, cache hit or miss,
// how long it took and how it ended. The app's real logger writes to a stream the test reads.
import { describe, it, expect, vi } from 'vitest';
import { createApp } from '../../../src/server/index';
import { Cache } from '../../../src/server/cache';

const fakeResult = {
  query: {
    from: { lat: -37.64, lon: 145.19 }, to: { lat: -37.86, lon: 144.89 },
    minBikeKm: 0, maxBikeKm: 20, maxTransfers: 0, enrich: true,
    preferBikePath: false, hillWeight: 0, goal: 'commute', mode: 'bike-only',
  },
  itineraries: [{
    labels: ['recommended', 'fastest'],
    totalTimeMin: 60, bikeKm: 25, bikeMin: 60,
    trainKm: 0, trainMin: 0, waitMin: 0, transfers: 0,
    legs: [{ mode: 'bike',
      from: { lat: -37.64, lon: 145.19 }, to: { lat: -37.86, lon: 144.89 },
      km: 25, min: 60,
      geometry: { type: 'LineString', coordinates: [[145.19, -37.64], [144.89, -37.86]] } }],
  }],
};

const BODY = { origin: { lat: -37.64, lon: 145.19 }, destination: { lat: -37.86, lon: 144.89 }, mode: 'bike-only', goal: 'commute' };

// A real Cache over an in-memory stand-in for the two redis calls it makes.
function memoryCache(): Cache {
  const store = new Map<string, string>();
  return new Cache({
    get: async (k: string) => store.get(k) ?? null,
    setex: async (k: string, _ttl: number, v: string) => { store.set(k, v); return 'OK'; },
  } as never);
}

function appWithLog(opts: { planFn: () => Promise<unknown>; cache: Cache | null }) {
  const lines: string[] = [];
  const app = createApp({
    logger: { level: 'info', stream: { write: (line: string) => { lines.push(line); } } },
    planFn: opts.planFn as never, cache: opts.cache, nominatimUrl: 'http://x',
  });
  const planLogs = () => lines.map((l) => JSON.parse(l)).filter((l) => l.msg === 'plan request');
  const post = (payload: unknown, accept = 'application/json') => app.inject({
    method: 'POST', url: '/api/plan', headers: { 'content-type': 'application/json', accept }, payload: payload as never,
  });
  return { app, planLogs, post };
}

describe('POST /api/plan request log', () => {
  it('logs one line with the resolved params, a cache miss, the duration and the outcome', async () => {
    const { app, planLogs, post } = appWithLog({ planFn: vi.fn(async () => fakeResult), cache: memoryCache() });
    const res = await post(BODY);
    expect(res.statusCode).toBe(200);
    const logs = planLogs();
    expect(logs).toHaveLength(1);
    const [log] = logs;
    expect(log.level).toBe(30);
    expect(log.plan.outcome).toBe('ok');
    expect(log.plan.cache).toBe('miss');
    expect(log.plan.itineraries).toBe(1);
    expect(log.plan.key).toBe(res.headers['x-plan-key']);
    expect(typeof log.plan.ms).toBe('number');
    expect(log.plan.ms).toBeGreaterThanOrEqual(0);
    expect(log.plan.params).toMatchObject({ from: { lat: -37.64, lon: 145.19 }, to: { lat: -37.86, lon: 144.89 }, mode: 'bike-only', goal: 'commute' });
    await app.close();
  });

  it('logs a hit when the same plan is asked for again, and does not plan twice', async () => {
    const planFn = vi.fn(async () => fakeResult);
    const { app, planLogs, post } = appWithLog({ planFn, cache: memoryCache() });
    await post(BODY);
    await post(BODY, 'text/html');
    expect(planLogs().map((l) => [l.plan.cache, l.plan.outcome])).toEqual([['miss', 'ok'], ['hit', 'ok']]);
    expect(planFn).toHaveBeenCalledOnce();
    await app.close();
  });

  it('says the cache is off when there is none', async () => {
    const { app, planLogs, post } = appWithLog({ planFn: async () => fakeResult, cache: null });
    await post(BODY);
    expect(planLogs()[0].plan.cache).toBe('off');
    await app.close();
  });

  it('logs a plan that failed, with its error', async () => {
    const { app, planLogs, post } = appWithLog({ planFn: async () => { throw new Error('graphhopper is down'); }, cache: memoryCache() });
    const res = await post(BODY);
    expect(res.statusCode).toBe(500);
    const [log] = planLogs();
    expect(log.plan).toMatchObject({ outcome: 'failed', cache: 'miss', error: 'graphhopper is down' });
    expect(log.plan.params.mode).toBe('bike-only');
    expect(log.plan.itineraries).toBeUndefined();
    await app.close();
  });

  it('logs a request that could not be understood, without params', async () => {
    const { app, planLogs, post } = appWithLog({ planFn: async () => fakeResult, cache: null });
    const res = await post({ origin: { lat: -37.64, lon: 145.19 } });
    expect(res.statusCode).toBe(400);
    const [log] = planLogs();
    expect(log.plan.outcome).toBe('bad_input');
    expect(typeof log.plan.error).toBe('string');
    expect(log.plan.params).toBeUndefined();
    expect(log.plan.cache).toBeUndefined();
    await app.close();
  });
});
