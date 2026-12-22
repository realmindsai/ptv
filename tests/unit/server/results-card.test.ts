// @vitest-environment jsdom
// The itinerary card's summary line, as the browser renders it from the JSON plan (ptv-bhz).
// tests/integration/server/plan-card.test.ts holds the server-rendered card to the same lines.
import { beforeEach, describe, expect, it } from 'vitest';
import './leaflet-warning';
// @ts-expect-error - importing untyped JS module
import { renderResultsSheet } from '../../../src/server/static-assets/atlas.js';

const A = { lat: -37.64, lon: 145.19 };
const B = { lat: -37.86, lon: 144.89 };

function itinerary(over: Record<string, unknown>) {
  return {
    labels: ['recommended'],
    totalTimeMin: 71, bikeKm: 8, bikeMin: 30,
    trainKm: 20, trainMin: 34, waitMin: 7.4, transfers: 0,
    legs: [
      { mode: 'bike', from: A, to: B, km: 5, min: 18 },
      { mode: 'train', from: A, to: B, routeName: 'Hurstbridge', departUtc: '2026-12-22T21:00:00Z', arriveUtc: '2026-12-22T21:34:00Z' },
      { mode: 'bike', from: A, to: B, km: 3, min: 12 },
    ],
    ...over,
  };
}

function cardMeta(it: Record<string, unknown>): string {
  renderResultsSheet({ query: {}, itineraries: [it] });
  return document.querySelector('.itinerary-card__meta')!.textContent!.replace(/\s+/g, ' ').trim();
}

describe('renderResultsSheet: the card summary line', () => {
  beforeEach(() => { document.body.innerHTML = '<div id="results"></div>'; });

  it('shows wait, climb and on-path share when the itinerary has them', () => {
    expect(cardMeta(itinerary({ ascendM: 120.6, bikeKmOnPath: 6 })))
      .toBe('8.0 km bike · 0 transfers · 34 min train · 7 min wait · 121 m ↑ · 75% path');
  });

  it('leaves out what the itinerary does not have', () => {
    expect(cardMeta(itinerary({ waitMin: 0 }))).toBe('8.0 km bike · 0 transfers · 34 min train');
  });

  it('leaves out a wait that rounds to nothing, or that an older cached plan lacks', () => {
    expect(cardMeta(itinerary({ waitMin: 0.4 }))).toBe('8.0 km bike · 0 transfers · 34 min train');
    expect(cardMeta(itinerary({ waitMin: undefined }))).toBe('8.0 km bike · 0 transfers · 34 min train');
  });

  it('shows a climb of zero and an on-path share of zero, which are measurements', () => {
    expect(cardMeta(itinerary({ waitMin: 12, ascendM: 0, bikeKmOnPath: 0 })))
      .toBe('8.0 km bike · 0 transfers · 34 min train · 12 min wait · 0 m ↑ · 0% path');
  });

  it('draws the segment bar, one cell per leg, sized by its minutes', () => {
    renderResultsSheet({ query: {}, itineraries: [itinerary({})] });
    const cells = [...document.querySelectorAll('.itinerary-card .seg-bar .seg')] as HTMLElement[];
    expect(cells.map((c) => [c.className, c.style.flex.split(' ')[0]])).toEqual([
      ['seg seg--bike', '18'], ['seg seg--train', '34'], ['seg seg--bike', '12'],
    ]);
  });
});
