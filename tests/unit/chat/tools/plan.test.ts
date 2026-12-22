import { describe, it, expect, vi } from 'vitest';
import { makePlanTool } from '../../../../src/chat/tools/plan';
import type { ChatCtx, SseEvent } from '../../../../src/chat/types';

describe('plan tool', () => {
  it('emits one path_add per itinerary and returns a compact summary', async () => {
    const events: SseEvent[] = [];
    const ctx: ChatCtx = { emit: (e) => events.push(e) };
    const planFn = vi.fn().mockResolvedValue({
      query: {} as any,
      itineraries: [
        {
          labels: ['recommended'], totalTimeMin: 65, bikeKm: 14, bikeMin: 50,
          bikeKmOnPath: 12, trainKm: 4, trainMin: 10, waitMin: 5,
          transfers: 0, legs: [],
        },
        {
          labels: ['fastest'], totalTimeMin: 55, bikeKm: 6, bikeMin: 25,
          bikeKmOnPath: 4, trainKm: 10, trainMin: 25, waitMin: 5,
          transfers: 1, legs: [],
        },
      ],
    });
    const t = makePlanTool(ctx, planFn, () => 'fixed-id');
    const out = await t.handler({
      from: { lat: -37.8, lon: 144.96 },
      to: { lat: -37.74, lon: 145.19 },
    });

    const paths = events.filter(e => e.type === 'path_add');
    expect(paths).toHaveLength(2);
    expect(paths[0]).toMatchObject({ type: 'path_add', label: 'recommended' });

    expect(out).toMatchObject({
      ok: true,
      itineraryCount: 2,
      summaries: [
        expect.objectContaining({ label: 'recommended', totalTimeMin: 65, bikeKm: 14, trainKm: 4, transfers: 0, bikeKmOnPath: 12 }),
        expect.objectContaining({ label: 'fastest',     totalTimeMin: 55, bikeKm: 6,  trainKm: 10, transfers: 1, bikeKmOnPath: 4  }),
      ],
    });
  });

  it('returns ok:false with empty result', async () => {
    const ctx: ChatCtx = { emit: vi.fn() };
    const planFn = vi.fn().mockResolvedValue({ query: {} as any, itineraries: [] });
    const t = makePlanTool(ctx, planFn, () => 'id');
    const out = await t.handler({
      from: { lat: 0, lon: 0 }, to: { lat: 1, lon: 1 },
    });
    expect(out).toEqual({ ok: false, error: 'No itineraries found' });
  });

  it('filters out unlabeled candidates (labelAndSort leftovers), only emits finalists', async () => {
    const events: SseEvent[] = [];
    const ctx: ChatCtx = { emit: (e) => events.push(e) };
    const planFn = vi.fn().mockResolvedValue({
      query: {} as any,
      itineraries: [
        // Finalist:
        { labels: ['fastest'], totalTimeMin: 55, bikeKm: 8, bikeMin: 30, trainKm: 6,
          trainMin: 20, waitMin: 5, transfers: 0, legs: [] },
        // Unlabeled candidates (orchestrator leftovers — should NOT render):
        { labels: [], totalTimeMin: 70, bikeKm: 9,  bikeMin: 35, trainKm: 4, trainMin: 25, waitMin: 10, transfers: 1, legs: [] },
        { labels: [], totalTimeMin: 72, bikeKm: 10, bikeMin: 40, trainKm: 3, trainMin: 25, waitMin: 7,  transfers: 1, legs: [] },
        { labels: [], totalTimeMin: 80, bikeKm: 12, bikeMin: 50, trainKm: 2, trainMin: 20, waitMin: 10, transfers: 1, legs: [] },
      ],
    });
    const t = makePlanTool(ctx, planFn, () => 'id');
    const out = await t.handler({
      from: { lat: -37.8, lon: 144.96 }, to: { lat: -37.7, lon: 145.1 },
    });
    expect(events.filter(e => e.type === 'path_add')).toHaveLength(1);
    expect(out).toMatchObject({ ok: true, itineraryCount: 1 });
  });

  it('returns a feasibility-specific error when itineraries exist but none labeled', async () => {
    const ctx: ChatCtx = { emit: vi.fn() };
    const planFn = vi.fn().mockResolvedValue({
      query: {} as any,
      itineraries: [
        { labels: [], totalTimeMin: 200, bikeKm: 1, bikeMin: 5, trainKm: 0, trainMin: 0, waitMin: 0, transfers: 0, legs: [] },
      ],
    });
    const t = makePlanTool(ctx, planFn, () => 'id');
    const out = await t.handler({ from: { lat: 0, lon: 0 }, to: { lat: 1, lon: 1 } });
    expect(out).toEqual({ ok: false, error: 'No feasible itinerary matched the constraints' });
  });

  it('coerces maxTransfers=0 in bike-only mode (orchestrator invariant)', async () => {
    const ctx: ChatCtx = { emit: vi.fn() };
    const planFn = vi.fn().mockResolvedValue({ query: {} as any, itineraries: [] });
    const t = makePlanTool(ctx, planFn, () => 'id');
    await t.handler({
      from: { lat: 0, lon: 0 }, to: { lat: 1, lon: 1 },
      mode: 'bike-only',
      maxTransfers: 1,  // should be coerced to 0
    });
    expect(planFn).toHaveBeenCalledWith(expect.objectContaining({
      mode: 'bike-only',
      maxTransfers: 0,
    }));
  });
});

// ptv-4ml: the summary used to carry tripDepartLocal / tripArriveLocal, which were the first
// train's departure and the last train's arrival. The model quoted them as the trip's own times,
// an hour early for a trip that ends with a long ride.
describe('plan tool: the trip window in a summary', () => {
  const A = { lat: -37.867, lon: 144.98 };
  const B = { lat: -37.639, lon: 145.192 };
  const S = { lat: -37.82, lon: 145.0 };

  const bike = (min: number, km: number) => ({ mode: 'bike' as const, from: A, to: S, km, min, geometry: { type: 'LineString', coordinates: [] } });
  const train = (departUtc: string, arriveUtc: string, fromStopName: string, toStopName: string) => ({
    mode: 'train' as const, from: S, to: S, routeName: 'Hurstbridge', fromStopName, toStopName,
    departUtc, arriveUtc, runRef: 'r1', geometry: { type: 'LineString', coordinates: [] },
  });
  const itinerary = (legs: unknown[]) => ({
    labels: ['recommended'], totalTimeMin: 103, bikeKm: 18.4, bikeMin: 79,
    trainKm: 15, trainMin: 24, waitMin: 0, transfers: 0, legs,
  });

  async function summaryOf(legs: unknown[]): Promise<Record<string, unknown>> {
    const ctx: ChatCtx = { emit: () => {} };
    const planFn = vi.fn().mockResolvedValue({ query: {} as any, itineraries: [itinerary(legs)] });
    const out = await makePlanTool(ctx, planFn, () => 'id').handler({ from: A, to: B } as any) as any;
    expect(out.ok).toBe(true);
    return out.summaries[0];
  }

  it('gives the time to leave the origin and the time at the destination, rides included', async () => {
    // 2026-09-16 is a Wednesday; Melbourne is UTC+10 that day. The train runs 11:44 to 12:08.
    const s = await summaryOf([
      bike(20.2, 5),
      train('2026-09-16T01:44:00Z', '2026-09-16T02:08:00Z', 'Richmond', 'Nunawading'),
      bike(59.4, 13.4),
    ]);
    expect(s.leaveOriginByLocal).toBe('11:24 (Wed)');
    expect(s.firstTrainDepartLocal).toBe('11:44 (Wed)');
    expect(s.lastTrainArriveLocal).toBe('12:08 (Wed)');
    expect(s.arriveDestinationLocal).toBe('13:07 (Wed)');
    // The same minutes the legs show, so the model's own sum agrees: 12:08 + 59 = 13:07.
    expect((s.legs as any[]).map((l) => l.min)).toEqual([20, undefined, 59]);
  });

  it('no longer offers the train window under a name that reads as the trip', async () => {
    const s = await summaryOf([bike(20, 5), train('2026-09-16T01:44:00Z', '2026-09-16T02:08:00Z', 'Richmond', 'Nunawading'), bike(59, 13.4)]);
    expect(s).not.toHaveProperty('tripDepartLocal');
    expect(s).not.toHaveProperty('tripArriveLocal');
  });

  it('equals the train times when the trip starts and ends at a station', async () => {
    const s = await summaryOf([train('2026-09-16T01:44:00Z', '2026-09-16T02:08:00Z', 'Richmond', 'Nunawading')]);
    expect(s.leaveOriginByLocal).toBe('11:44 (Wed)');
    expect(s.arriveDestinationLocal).toBe('12:08 (Wed)');
  });

  it('spans both trains of a transfer, and leaves a ride between them out of both ends', async () => {
    const s = await summaryOf([
      bike(10, 2),
      train('2026-09-16T01:44:00Z', '2026-09-16T02:08:00Z', 'Richmond', 'Clifton Hill'),
      bike(7, 1.5),
      train('2026-09-16T02:20:00Z', '2026-09-16T02:50:00Z', 'Clifton Hill', 'Eltham'),
      bike(15, 4),
      bike(5, 1),
    ]);
    expect(s.leaveOriginByLocal).toBe('11:34 (Wed)');
    expect(s.firstTrainDepartLocal).toBe('11:44 (Wed)');
    expect(s.lastTrainArriveLocal).toBe('12:50 (Wed)');
    expect(s.arriveDestinationLocal).toBe('13:10 (Wed)');
  });

  it('names the next day when the last ride ends after midnight', async () => {
    // Train arrives 23:50 Wednesday; a 30 minute ride ends 00:20 Thursday.
    const s = await summaryOf([bike(5, 1), train('2026-09-16T13:20:00Z', '2026-09-16T13:50:00Z', 'Richmond', 'Eltham'), bike(30, 8)]);
    expect(s.lastTrainArriveLocal).toBe('23:50 (Wed)');
    expect(s.arriveDestinationLocal).toBe('00:20 (Thu)');
  });

  it('has no clock times for a bike-only trip, which the planner does not time', async () => {
    const s = await summaryOf([bike(95, 28)]);
    for (const k of ['leaveOriginByLocal', 'firstTrainDepartLocal', 'lastTrainArriveLocal', 'arriveDestinationLocal']) {
      expect(s[k]).toBeUndefined();
    }
  });
});

// The description is what the model knows about the tool. It used to say an arrive-by search
// "picks the latest one that meets the deadline"; the planner searches a fixed window two to
// three hours before the deadline (seed = deadline - 180 min, 60 min of departures).
describe('plan tool: what it tells the model about arrive-by', () => {
  it('does not claim to return the latest trip that meets the deadline', () => {
    const t = makePlanTool({ emit: () => {} }, vi.fn(), () => 'id');
    expect(t.description).not.toMatch(/picks\s+the latest/);
    expect(t.description).toMatch(/not the latest/);
    expect(t.description).toMatch(/reaches the destination by the\s+deadline/);
  });
});
