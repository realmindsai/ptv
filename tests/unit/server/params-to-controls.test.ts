// @vitest-environment jsdom
// projectParamsToControls against the page's own markup (ptv-65m). The browser tests in
// tests/e2e/atlas.spec.ts cover the three places it is called from; these cover the edges.
import { beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import './leaflet-warning';
// @ts-expect-error - importing untyped JS module
import { DEFAULTS, createStateMachine, projectParamsToControls, syncParamsFromHiddenInputs } from '../../../src/server/static-assets/atlas.js';

const PAGE = readFileSync(resolve(__dirname, '../../../src/server/templates/page.html'), 'utf8');
const BODY = PAGE.slice(PAGE.indexOf('<body'), PAGE.indexOf('</body>')).replace(/<script[\s\S]*?<\/script>/g, '');

const value = (id: string) => (document.getElementById(id) as HTMLInputElement).value;
const text = (id: string) => document.getElementById(id)!.textContent;
const active = (attr: string) => [...document.querySelectorAll(`[data-${attr}].is-active`)].map((b) => (b as HTMLElement).dataset[attr]);

describe('projectParamsToControls', () => {
  beforeEach(() => { document.body.innerHTML = BODY; });

  it('does nothing, quietly, on a page without the controls', () => {
    document.body.innerHTML = '';
    expect(() => projectParamsToControls({ ...DEFAULTS, goal: 'max-path' })).not.toThrow();
  });

  it('writes params that the settings sync reads back unchanged', () => {
    const params = {
      mode: 'bike-only', goal: 'day-ride', depart: '07:15', arriveBy: '',
      minBikeKm: 3, maxBikeKm: 30, maxTransfers: 1, hillWeight: -0.5,
      minOnPathFraction: 0.25, preferBikePath: true,
    };
    projectParamsToControls(params);
    const sm = createStateMachine();   // no origin or destination, so the sync plans nothing
    syncParamsFromHiddenInputs(sm);
    expect({ ...sm.state.params, minOnPathFraction: Number(sm.state.params.minOnPathFraction) }).toEqual(params);
    expect(text('chip-when-text')).toBe('07:15');
    expect(active('when')).toEqual(['depart']);
  });

  it('fills what a partial set leaves out from the defaults', () => {
    projectParamsToControls({ ...DEFAULTS, goal: 'max-path', maxTransfers: 3, preferBikePath: true });
    projectParamsToControls({ goal: 'day-ride' });
    expect(value('param-goal')).toBe('day-ride');
    expect(value('param-maxTransfers')).toBe('0');
    expect(value('param-preferBikePath')).toBe('false');
    expect(active('transfers')).toEqual(['0']);
    expect((document.getElementById('ps-preferBikePath') as HTMLInputElement).checked).toBe(false);
    expect(text('chip-flags-count')).toBe('');
  });

  it('shows the defaults as "now", with no time and no on-path minimum', () => {
    projectParamsToControls({ ...DEFAULTS, arriveBy: '09:00', minOnPathFraction: 0.5 });
    projectParamsToControls({ ...DEFAULTS });
    expect(active('when')).toEqual(['now']);
    expect(value('ps-time')).toBe('');
    expect(value('param-arriveBy')).toBe('');
    expect(value('param-depart')).toBe('');
    expect(text('chip-when-text')).toBe('now');
    expect(value('param-minOnPathFraction')).toBe('');
    expect(text('ps-minOnPath-out')).toBe('0%');
    expect(value('param-maxBikeKm')).toBe('40');
    expect(value('ps-maxBikeKm')).toBe('40');
  });

  // A hand-written URL can carry both. The hidden inputs keep both, so the plan request does not
  // change; the visible control shows one of them, with its own time.
  it('shows arrive-by, with its time, when a set carries both times', () => {
    projectParamsToControls({ ...DEFAULTS, depart: '07:00', arriveBy: '09:00' });
    expect(active('when')).toEqual(['arriveBy']);
    expect(value('ps-time')).toBe('09:00');
    expect(text('chip-when-text')).toBe('arr 09:00');
    expect(value('param-depart')).toBe('07:00');
    expect(value('param-arriveBy')).toBe('09:00');
  });
});
