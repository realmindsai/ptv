// @vitest-environment jsdom
// A recent-trip row carries a small segment bar when the trip was saved with its segments (ptv-cw5).
import { beforeEach, describe, expect, it } from 'vitest';
import './leaflet-warning';
// @ts-expect-error - importing untyped JS module
import { createStateMachine, renderRecentsAccordion } from '../../../src/server/static-assets/atlas.js';
// @ts-expect-error - importing untyped JS module
import { addRecent } from '../../../src/server/static-assets/recents.js';

const A = { lat: -37.64, lon: 145.19 };
const B = { lat: -37.86, lon: 144.89 };
const SEGS = [
  { kind: 'bike', min: 18, label: '5.0km' },
  { kind: 'train', min: 34, label: 'Hurstbridge' },
  { kind: 'bike', min: 12, label: '3.0km' },
];

function rows(): HTMLElement[] {
  renderRecentsAccordion(createStateMachine());
  return [...document.querySelectorAll('.recents-row')] as HTMLElement[];
}

describe('renderRecentsAccordion: the mini segment bar', () => {
  beforeEach(() => {
    localStorage.clear();
    document.body.innerHTML = '<div id="acc-recents-body"></div>';
  });

  it('draws one cell per segment, sized by its minutes, inside the row', () => {
    addRecent({ origin: A, destination: B, originLabel: 'Hurstbridge', destinationLabel: 'Newport', totalTimeMin: 71, bikeKm: 8, segments: SEGS });
    const [row] = rows();
    const cells = [...row.querySelectorAll('.seg-bar--mini .seg')] as HTMLElement[];
    expect(cells.map((c) => [c.className, c.style.flex.split(' ')[0], c.title])).toEqual([
      ['seg seg--bike', '18', '5.0km'], ['seg seg--train', '34', 'Hurstbridge'], ['seg seg--bike', '12', '3.0km'],
    ]);
    expect(row.querySelector('.seg__min')).toBeNull();
    // The labels are still there, above it.
    expect(row.querySelector('.recents-row__from')!.textContent).toBe('Hurstbridge');
  });

  it('draws no bar for a trip saved before segments were kept', () => {
    addRecent({ origin: A, destination: B, totalTimeMin: 71, bikeKm: 8 });
    const [row] = rows();
    expect(row.querySelector('.seg-bar')).toBeNull();
    expect(row.querySelector('.recents-row__to')).not.toBeNull();
  });

  it('draws no bar, and still lists the trip, when the saved segments are not usable', () => {
    for (const segments of ['bike', 7, {}, [], [null], [{ kind: 'bike' }], [{ kind: 'rocket', min: 5, label: 'x' }], [{ kind: 'bike', min: 'long', label: 'x' }]]) {
      localStorage.clear();
      addRecent({ origin: A, destination: B, totalTimeMin: 71, bikeKm: 8, segments });
      const got = rows();
      expect(got).toHaveLength(1);
      expect(got[0].querySelector('.seg-bar')).toBeNull();
    }
  });

  it('treats a saved label as text', () => {
    addRecent({ origin: A, destination: B, totalTimeMin: 71, bikeKm: 8, segments: [{ kind: 'train', min: 20, label: '"><img src=x onerror=alert(1)>' }] });
    const [row] = rows();
    expect(row.querySelector('img')).toBeNull();
    expect((row.querySelector('.seg') as HTMLElement).title).toBe('"><img src=x onerror=alert(1)>');
  });
});
