// ABOUTME: Captures the one console.error atlas.js makes when imported without Leaflet.
// ABOUTME: Import this BEFORE atlas.js; modules evaluate in import order.
//
// atlas.js runs init() at import. Under jsdom there is no window.L, so init()
// reports it and returns. That is the expected path for these helper tests, not
// a script-order fault: page.html loads leaflet.js (a classic script in <head>)
// before the atlas.js module at the end of <body> (ptv-qgf).
import { afterAll, expect } from 'vitest';

export const LEAFLET_MISSING = 'atlas: Leaflet (window.L) not loaded — check script order in page.html';

const captured: unknown[][] = [];
const original = console.error;
console.error = (...args: unknown[]) => { captured.push(args); };

afterAll(() => {
  console.error = original;
  // Exactly the one expected report. Anything else a test printed fails here.
  expect(captured).toEqual([[LEAFLET_MISSING]]);
});
