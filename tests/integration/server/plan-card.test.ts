// The itinerary card's summary line, as the server renders it (ptv-bhz): bike km, transfers and
// train minutes always; wait, climb and on-path share when the itinerary has them.
import { describe, it, expect } from 'vitest';
import { createApp } from '../../../src/server/index';

const A = { lat: -37.64, lon: 145.19 };
const B = { lat: -37.86, lon: 144.89 };
const S1 = { lat: -37.7, lon: 145.1 };
const S2 = { lat: -37.82, lon: 144.95 };

function itinerary(over: Record<string, unknown>) {
  return {
    labels: ['recommended'],
    totalTimeMin: 71, bikeKm: 8, bikeMin: 30,
    trainKm: 20, trainMin: 34, waitMin: 7.4, transfers: 0,
    legs: [
      { mode: 'bike', from: A, to: S1, km: 5, min: 18, geometry: { type: 'LineString', coordinates: [[145.19, -37.64], [145.1, -37.7]] } },
      { mode: 'train', from: S1, to: S2, routeName: 'Hurstbridge', departUtc: '2026-12-22T21:00:00Z', arriveUtc: '2026-12-22T21:34:00Z',
        geometry: { type: 'LineString', coordinates: [[145.1, -37.7], [144.95, -37.82]] } },
      { mode: 'bike', from: S2, to: B, km: 3, min: 12, geometry: { type: 'LineString', coordinates: [[144.95, -37.82], [144.89, -37.86]] } },
    ],
    ...over,
  };
}

async function cardMeta(it: Record<string, unknown>): Promise<string> {
  const result = { query: { from: A, to: B }, itineraries: [it] };
  const app = createApp({ logger: false, planFn: (async () => result) as never, cache: null, nominatimUrl: 'http://x' });
  const res = await app.inject({
    method: 'POST', url: '/api/plan',
    headers: { 'content-type': 'application/json', accept: 'text/html' },
    payload: { origin: A, destination: B },
  });
  await app.close();
  expect(res.statusCode).toBe(200);
  const meta = /<div class="itinerary-card__meta">([\s\S]*?)<\/div>/.exec(res.body);
  expect(meta).not.toBeNull();
  // Tags out, whitespace collapsed: the line as someone reads it.
  return meta![1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
}

describe('POST /api/plan (HTML): the card summary line', () => {
  it('shows wait, climb and on-path share when the itinerary has them', async () => {
    expect(await cardMeta(itinerary({ ascendM: 120.6, bikeKmOnPath: 6 })))
      .toBe('8.0 km bike · 0 transfers · 34 min train · 7 min wait · 121 m ↑ · 75% path');
  });

  it('leaves out what the itinerary does not have', async () => {
    expect(await cardMeta(itinerary({ waitMin: 0 }))).toBe('8.0 km bike · 0 transfers · 34 min train');
  });

  it('leaves out a wait that rounds to nothing', async () => {
    expect(await cardMeta(itinerary({ waitMin: 0.4 }))).toBe('8.0 km bike · 0 transfers · 34 min train');
  });

  it('shows a climb of zero and an on-path share of zero, which are measurements', async () => {
    expect(await cardMeta(itinerary({ waitMin: 12, ascendM: 0, bikeKmOnPath: 0 })))
      .toBe('8.0 km bike · 0 transfers · 34 min train · 12 min wait · 0 m ↑ · 0% path');
  });
});
