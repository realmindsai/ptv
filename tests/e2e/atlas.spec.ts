/**
 * Playwright e2e for the Atlas shell.
 *
 * Setup (one-time): `npx playwright install chromium`
 * Run: `npm run test:e2e:browser`
 *
 * This is NOT part of `npm test` because it requires a browser binary (Chromium).
 * The separate `test:e2e:browser` script invokes `playwright test` directly.
 */
import { test, expect } from '@playwright/test';
import { spawn, ChildProcessWithoutNullStreams } from 'child_process';

let proc: ChildProcessWithoutNullStreams;
const PORT = 18086;
const BASE = `http://127.0.0.1:${PORT}`;

test.beforeAll(async () => {
  proc = spawn('node', ['dist/index.js', 'serve', '--port', String(PORT), '--host', '127.0.0.1'], {
    stdio: 'pipe',
    env: { ...process.env, NOMINATIM_URL: 'http://x', REDIS_URL: '' },
  });
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('serve did not boot in 10s')), 10000);
    const onData = (b: Buffer) => {
      if (b.toString().includes(String(PORT))) { clearTimeout(t); resolve(); }
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
  });
}, 15000);

test.afterAll(() => proc?.kill('SIGTERM'));

test('Atlas shell renders core structure', async ({ page }) => {
  // Register before navigation so initial-document asset failures are captured.
  const failedRequests: string[] = [];
  page.on('requestfailed', (req) => failedRequests.push(req.url()));

  await page.goto(BASE);

  // Map container present.
  await expect(page.locator('#map')).toBeVisible();

  // Floating from/to pill present with inputs.
  await expect(page.locator('.from-to-pill')).toBeVisible();
  await expect(page.locator('input[name="origin-query"]')).toBeVisible();
  await expect(page.locator('input[name="destination-query"]')).toBeVisible();

  // v2 shell: pill starts in edit state (JS transitions from "empty" HTML attr to "edit").
  await expect(page.locator('#from-to-pill')).toHaveAttribute('data-state', 'edit');

  // v2 shell: FAB geolocate (renamed from #geolocate-from).
  await expect(page.locator('#fab-geolocate')).toBeVisible();

  // v2 shell: trip chips toolbar.
  await expect(page.locator('#trip-chips')).toBeVisible();
  await expect(page.locator('#trip-chips .chip[data-chip]')).toHaveCount(4);

  // v2 shell: no old plan-btn or CTA button.
  await expect(page.locator('#plan-btn')).toHaveCount(0);
  await expect(page.locator('.btn--cta')).toHaveCount(0);

  // Results sheet (unified sheet — check by id and data-snap).
  // Empty-state snaps to full per spec (recents IS the empty-state content).
  await expect(page.locator('section.sheet#sheet')).toBeVisible();
  await expect(page.locator('section.sheet#sheet')).toHaveAttribute('data-snap', 'full');

  // Vendored assets actually load (no failed /static/ requests).
  await page.waitForLoadState('networkidle');
  expect(failedRequests.filter((u) => u.includes('/static/'))).toEqual([]);
});

test('Atlas shell has no console errors on initial load', async ({ page }) => {
  const consoleErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  await page.goto(BASE);
  await page.waitForLoadState('networkidle');
  // Allow Leaflet warnings about CSS image paths since we haven't vendored marker icons,
  // but no real JS errors.
  expect(consoleErrors.filter((e) => !/marker-icon|leaflet image/i.test(e))).toEqual([]);
});

test('geocode autocomplete fills hidden inputs and submits a plan', async ({ page }) => {
  // Intercept geocode requests BEFORE navigation so the mock is active immediately.
  await page.route('**/api/geocode**', async (route) => {
    const html = [
      '<ul class="geocode-list">',
      '  <li class="geocode-item"',
      '      data-lat="-37.64"',
      '      data-lon="145.19"',
      '      data-label="Hurstbridge VIC">',
      '    <span class="geocode-label">Hurstbridge VIC</span>',
      '    <span class="geocode-coord">-37.64, 145.19</span>',
      '  </li>',
      '</ul>',
    ].join('\n');
    await route.fulfill({ status: 200, contentType: 'text/html', body: html });
  });

  await page.goto(BASE);

  // Use pressSequentially so real keyup events fire (page.fill skips keyboard events
  // and HTMX would not trigger the hx-get autocomplete).
  const fromInput = page.locator('input[name="origin-query"]');
  await fromInput.click();
  await fromInput.pressSequentially('hurst', { delay: 50 });

  // HTMX fires after its 300ms delay; wait for the injected suggestion to appear.
  await expect(page.locator('#origin-suggest .geocode-item')).toBeVisible({ timeout: 5000 });

  // Empty-state starts at full snap; collapse to peek so the sheet doesn't
  // intercept pointer events on the dropdown.
  await page.evaluate(() => { const s = document.getElementById('sheet'); if (s) s.dataset.snap = 'peek'; });

  // Click the suggestion.
  await page.locator('#origin-suggest .geocode-item').first().click();

  // Hidden inputs must be populated by the click handler.
  await expect(page.locator('input[name="origin[lat]"]')).toHaveValue('-37.64');
  await expect(page.locator('input[name="origin[lon]"]')).toHaveValue('145.19');

  // Visible text input must show the label.
  await expect(page.locator('input[name="origin-query"]')).toHaveValue('Hurstbridge VIC');

  // Dropdown must be cleared after selection.
  await expect(page.locator('#origin-suggest .geocode-item')).toHaveCount(0);
});

test('plan error responses are rendered into #results (atlas.js JS path)', async ({ page }) => {
  // atlas.js intercepts form submit and posts JSON to /api/plan. A 5xx response
  // triggers renderResultsError(), which writes a .error div. Verify user sees it.
  await page.route('**/api/plan', async (route) => {
    await route.fulfill({
      status: 500, contentType: 'application/json',
      body: JSON.stringify({ error: { message: 'simulated planner failure' } }),
    });
  });

  await page.goto(BASE);
  await page.waitForFunction(() => !!(window as any).__atlas);

  // Set origin and destination on the state machine, then fire the plan via import.
  await page.evaluate(() => {
    const sm = (window as any).__atlas.sm;
    sm.setState({
      origin:      { lat: -37.64, lon: 145.19 },
      destination: { lat: -37.86, lon: 144.89 },
    });
  });

  // Trigger firePlan via the exported function (atlas.js is a module; dynamic import
  // returns the same module record so exports are accessible).
  await page.evaluate(async () => {
    const mod = await import('/static/atlas.js');
    await (mod as any).firePlan((window as any).__atlas.sm);
  });

  await expect(page.locator('#results .error')).toBeVisible({ timeout: 3000 });
  await expect(page.locator('#results .error')).toContainText('simulated planner failure');
});

test('typing in autocomplete does not throw and does not flash plan indicator', async ({ page }) => {
  // Regression for two bugs:
  //  A) hx-disabled-elt="find ..." used HTMX 2.x syntax under HTMX 1.9.12; every keyup
  //     threw "Cannot read properties of null (reading 'htmx-internal-data')".
  //  B) hx-indicator on <form> was inherited by descendant inputs; the planning indicator
  //     on #results-sheet activated on every keystroke.
  const pageErrors: string[] = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));

  await page.route('**/api/geocode**', async (route) => {
    await route.fulfill({
      status: 200, contentType: 'text/html',
      body: '<ul class="geocode-list"><li class="geocode-item" data-lat="-37.64" data-lon="145.19" data-label="x">x</li></ul>',
    });
  });

  await page.goto(BASE);
  await page.locator('input[name="origin-query"]').pressSequentially('hurst', { delay: 50 });

  // Bug A: no page errors must surface during typing.
  expect(pageErrors).toEqual([]);

  // Bug B: the planning indicator (the sheet) must NOT be in htmx-request state
  // while the autocomplete is what's firing.
  const sheetClass = await page.evaluate(() => document.getElementById('sheet')?.className ?? '');
  expect(sheetClass).not.toContain('htmx-request');
});

test('form submits depart=HH:MM through to /api/plan', async ({ page }) => {
  // atlas.js auto-fires JSON to /api/plan when both endpoints are set and the user
  // interacts with the v3 unified sheet. Capture the JSON body and verify depart is present.
  let capturedJsonBody = '';
  await page.route('**/api/plan', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    const ct = route.request().headers()['content-type'] ?? '';
    if (!ct.includes('application/json')) {
      // HTMX form-encoded fallback — return empty result so it doesn't interfere.
      return route.fulfill({ status: 200, contentType: 'text/html', body: '' });
    }
    capturedJsonBody = route.request().postData() ?? '';
    const fake = {
      query: {},
      itineraries: [{
        labels: ['recommended'], totalTimeMin: 30, bikeKm: 10, bikeMin: 30,
        trainKm: 0, trainMin: 0, waitMin: 0, transfers: 0,
        legs: [{ mode: 'bike', from: { lat: -37.64, lon: 145.19 }, to: { lat: -37.86, lon: 144.89 }, km: 10, min: 30 }],
      }],
    };
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify(fake) });
  });

  await page.goto(BASE);
  await page.waitForFunction(() => !!(window as any).__atlas);

  // Pre-populate origin+destination so the auto-fire has both endpoints when the sheet is used.
  await page.evaluate(() => {
    (window as any).__atlas.sm.setState({
      origin:      { lat: -37.64, lon: 145.19 },
      destination: { lat: -37.86, lon: 144.89 },
    });
  });

  // Click the "when" chip → sheet should snap to full, when accordion opens + active
  await page.evaluate(() => document.getElementById('chip-when')?.click());
  await expect(page.locator('section.sheet#sheet')).toHaveAttribute('data-snap', 'full');
  await expect(page.locator('#acc-when')).toHaveAttribute('open', '');
  await expect(page.locator('#acc-when')).toHaveAttribute('data-acc-active', '');
  await expect(page.locator('#chip-when')).toHaveAttribute('data-active', '');

  // Pick depart-at, type 08:00, then close by tapping the chip again
  await page.locator('#acc-when-body [data-when="depart"]').click();
  await page.locator('#acc-when-body #ps-time').fill('08:00');
  // Tapping the active chip again collapses the accordion + snaps to peek
  await page.evaluate(() => document.getElementById('chip-when')?.click());
  await expect(page.locator('section.sheet#sheet')).toHaveAttribute('data-snap', 'peek');

  // Fire the plan explicitly (no auto-fire on close in v3).
  // wireFormSubmitGuard blocks requestSubmit(); use syncParamsFromHiddenInputs
  // which reads the hidden #param-* inputs into state and then calls firePlan.
  await page.evaluate(async () => {
    const mod = await import('/static/atlas.js');
    (mod as any).syncParamsFromHiddenInputs((window as any).__atlas.sm);
  });
  await expect(page.locator('#results .itinerary-card')).toHaveCount(1, { timeout: 5000 });

  const parsed = JSON.parse(capturedJsonBody);
  expect(parsed.depart).toBe('08:00');
});

// ---------------------------------------------------------------------------
// Phase 2: click-to-route, URL load, clear, geolocate, form submit (JS path)
// ---------------------------------------------------------------------------

test('click-to-route: two map clicks fire a plan', async ({ page }) => {
  // Stub /api/plan to a deterministic result so the test doesn't depend on
  // a live planner. This isolates the client-side wiring.
  await page.route('**/api/plan', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    const fake = {
      query: { from: { lat: -37.78, lon: 144.96 }, to: { lat: -37.86, lon: 144.92 } },
      itineraries: [{
        labels: ['recommended'],
        totalTimeMin: 30,
        bikeKm: 10.5,
        bikeMin: 30,
        trainKm: 0,
        trainMin: 0,
        waitMin: 0,
        transfers: 0,
        legs: [{ mode: 'bike', from: { lat: -37.78, lon: 144.96 }, to: { lat: -37.86, lon: 144.92 }, km: 10.5, min: 30 }],
      }],
    };
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify(fake) });
  });

  await page.goto(BASE);
  await page.waitForSelector('#map', { state: 'visible' });
  // Wait for atlas.js bootstrap.
  await page.waitForFunction(() => !!(window as any).__atlas);

  // Two map clicks (rough pixel coords inside the map div).
  // Empty-state starts at full snap; collapse to peek first so the sheet
  // doesn't intercept pointer events on the map.
  await page.evaluate(() => { const s = document.getElementById('sheet'); if (s) s.dataset.snap = 'peek'; });
  const map = page.locator('#map');
  const box = await map.boundingBox();
  if (!box) throw new Error('map not laid out');
  await map.click({ position: { x: box.width * 0.3, y: box.height * 0.4 } });
  await map.click({ position: { x: box.width * 0.7, y: box.height * 0.6 } });

  // Results sheet should populate.
  await expect(page.locator('#results .itinerary-card')).toHaveCount(1, { timeout: 5000 });
  await expect(page.locator('.itinerary-card__label')).toContainText('recommended');

  // URL should now have ?from=...&to=...
  await expect.poll(() => page.url()).toMatch(/\?from=.+&to=.+/);
});

test('URL load: ?from=...&to=... auto-fires the plan', async ({ page }) => {
  await page.route('**/api/plan', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    const fake = {
      query: { from: { lat: -37.78, lon: 144.96 }, to: { lat: -37.86, lon: 144.92 } },
      itineraries: [{
        labels: ['recommended'],
        totalTimeMin: 25, bikeKm: 8, bikeMin: 25,
        trainKm: 0, trainMin: 0, waitMin: 0, transfers: 0,
        legs: [{ mode: 'bike', from: { lat: -37.78, lon: 144.96 }, to: { lat: -37.86, lon: 144.92 }, km: 8, min: 25 }],
      }],
    };
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify(fake) });
  });

  await page.goto(`${BASE}/?from=-37.78,144.96&to=-37.86,144.92`);
  await page.waitForFunction(() => !!(window as any).__atlas);

  // Plan fires automatically.
  await expect(page.locator('#results .itinerary-card')).toHaveCount(1, { timeout: 5000 });
  await expect(page.locator('#origin-query')).toHaveValue(/-37\.78/);
  await expect(page.locator('#destination-query')).toHaveValue(/-37\.86/);
});

test('clear button removes pins, results, and URL state', async ({ page }) => {
  await page.route('**/api/plan', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    const fake = {
      query: { from: { lat: -37.78, lon: 144.96 }, to: { lat: -37.86, lon: 144.92 } },
      itineraries: [{
        labels: ['recommended'], totalTimeMin: 30, bikeKm: 10, bikeMin: 30,
        trainKm: 0, trainMin: 0, waitMin: 0, transfers: 0,
        legs: [{ mode: 'bike', from: { lat: -37.78, lon: 144.96 }, to: { lat: -37.86, lon: 144.92 }, km: 10, min: 30 }],
      }],
    };
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify(fake) });
  });

  await page.goto(`${BASE}/?from=-37.78,144.96&to=-37.86,144.92`);
  await page.waitForFunction(() => !!(window as any).__atlas);
  await expect(page.locator('#results .itinerary-card')).toHaveCount(1, { timeout: 5000 });

  await page.locator('#clear-trip').click();
  await expect(page.locator('#results .itinerary-card')).toHaveCount(0);
  await expect(page.locator('#origin-query')).toHaveValue('');
  await expect.poll(() => page.url()).not.toMatch(/\?from=/);
});

test('geolocation button fills origin with stubbed position', async ({ page, context }) => {
  await context.grantPermissions(['geolocation']);
  await context.setGeolocation({ latitude: -37.81, longitude: 144.96 });

  await page.goto(BASE);
  await page.waitForFunction(() => !!(window as any).__atlas);

  // v2: renamed from #geolocate-from to #fab-geolocate.
  // The unified sheet in peek state can intercept pointer events over the FAB,
  // so dispatch the click programmatically to bypass hit-testing.
  await page.evaluate(() => document.getElementById('fab-geolocate')?.click());

  // main's 8b07c3f gave geolocated origins the 'my location' label — the
  // input now shows that label rather than raw coords. URL still encodes coords.
  await expect(page.locator('#origin-query')).toHaveValue('my location', { timeout: 3000 });
  await expect.poll(() => page.url()).toMatch(/\?from=-37\.81/);
});

test('typed coords + state dispatch produces a plan', async ({ page }) => {
  // Regression: the JS path (state machine + firePlan) still works without a Plan
  // button. Drive through typed coords → sm.setState → firePlan export.
  await page.route('**/api/plan', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    const fake = {
      query: { from: { lat: -37.78, lon: 144.96 }, to: { lat: -37.86, lon: 144.92 } },
      itineraries: [{
        labels: ['recommended'], totalTimeMin: 30, bikeKm: 10, bikeMin: 30,
        trainKm: 0, trainMin: 0, waitMin: 0, transfers: 0,
        legs: [{ mode: 'bike', from: { lat: -37.78, lon: 144.96 }, to: { lat: -37.86, lon: 144.92 }, km: 10, min: 30 }],
      }],
    };
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify(fake) });
  });

  await page.goto(BASE);
  await page.waitForFunction(() => !!(window as any).__atlas);

  // Type raw coords (skipping geocode-suggest).
  await page.locator('#origin-query').fill('-37.78, 144.96');
  await page.locator('#destination-query').fill('-37.86, 144.92');

  // v2: no #plan-btn — dispatch via state machine + exported firePlan.
  await page.evaluate(async () => {
    const mod = await import('/static/atlas.js');
    const { parseDecimalCoord, firePlan } = mod as any;
    const sm = (window as any).__atlas.sm;
    const origin = parseDecimalCoord(
      (document.getElementById('origin-query') as HTMLInputElement).value,
    );
    const destination = parseDecimalCoord(
      (document.getElementById('destination-query') as HTMLInputElement).value,
    );
    sm.setState({ origin, destination });
    await firePlan(sm);
  });

  await expect(page.locator('#results .itinerary-card')).toHaveCount(1, { timeout: 5000 });
});

// ---------------------------------------------------------------------------
// v3 unified-sheet: chip+accordion param flow
// ---------------------------------------------------------------------------

test('v3 chip+accordion: chip-goal → max-path → syncParams fires plan with goal in body', async ({ page }) => {
  let capturedBody = '';
  await page.route('**/api/plan', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    const ct = route.request().headers()['content-type'] ?? '';
    if (!ct.includes('application/json')) {
      return route.fulfill({ status: 200, contentType: 'text/html', body: '' });
    }
    capturedBody = route.request().postData() ?? '';
    await route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        query: {},
        itineraries: [{
          labels: ['recommended'], totalTimeMin: 30, bikeKm: 10, bikeMin: 30,
          trainKm: 0, trainMin: 0, waitMin: 0, transfers: 0,
          legs: [{ mode: 'bike', from: { lat: -37.64, lon: 145.19 }, to: { lat: -37.86, lon: 144.89 }, km: 10, min: 30 }],
        }],
      }),
    });
  });

  await page.goto(BASE);
  await page.waitForFunction(() => !!(window as any).__atlas);

  // Pre-populate origin+destination so firePlan has both endpoints when syncParams is called.
  await page.evaluate(() => {
    (window as any).__atlas.sm.setState({
      origin:      { lat: -37.64, lon: 145.19 },
      destination: { lat: -37.86, lon: 144.89 },
    });
  });

  await page.evaluate(() => document.getElementById('chip-goal')?.click());
  await expect(page.locator('section.sheet#sheet')).toHaveAttribute('data-snap', 'full');
  await expect(page.locator('#acc-goal')).toHaveAttribute('open', '');

  // Select max-path and verify the hidden input updated
  await page.locator('#acc-goal-body input[name="ps-goal"][value="max-path"]').check();
  await expect(page.locator('#param-goal')).toHaveValue('max-path');

  // Tap the chip again to close (replaces the old "done" button)
  await page.evaluate(() => document.getElementById('chip-goal')?.click());
  await expect(page.locator('#acc-goal')).not.toHaveAttribute('open', '');

  // Fire the plan explicitly.
  // wireFormSubmitGuard blocks requestSubmit(); use syncParamsFromHiddenInputs
  // which reads the hidden #param-* inputs into state and then calls firePlan.
  await page.evaluate(async () => {
    const mod = await import('/static/atlas.js');
    (mod as any).syncParamsFromHiddenInputs((window as any).__atlas.sm);
  });
  await expect(page.locator('#results .itinerary-card')).toHaveCount(1, { timeout: 5000 });

  const parsed = JSON.parse(capturedBody);
  expect(parsed.goal).toBe('max-path');
});

test('handle cycles peek → mid → full → peek', async ({ page }) => {
  await page.goto(BASE);
  await page.waitForFunction(() => !!(window as any).__atlas);
  const sheet = page.locator('section.sheet#sheet');
  // Initial state can vary (full if empty recents flow; peek if loaded with state).
  // Force peek by clicking the handle until we land there.
  for (let i = 0; i < 3; i++) {
    if (await sheet.getAttribute('data-snap') === 'peek') break;
    await page.locator('#sheet-handle').click();
  }
  await expect(sheet).toHaveAttribute('data-snap', 'peek');
  await page.locator('#sheet-handle').click();
  await expect(sheet).toHaveAttribute('data-snap', 'mid');
  await page.locator('#sheet-handle').click();
  await expect(sheet).toHaveAttribute('data-snap', 'full');
  await page.locator('#sheet-handle').click();
  await expect(sheet).toHaveAttribute('data-snap', 'peek');
});

test('clear-trip × snaps sheet to full and opens recents accordion', async ({ page }) => {
  await page.goto(BASE);
  await page.waitForFunction(() => !!(window as any).__atlas);
  // Put the pill in a "set" state so the × button is in the DOM and clickable
  await page.evaluate(() => {
    (window as any).__atlas.sm.setState({
      origin:      { lat: -37.64, lon: 145.19 },
      destination: { lat: -37.86, lon: 144.89 },
    });
  });
  await page.evaluate(() => document.getElementById('clear-trip')?.click());
  await expect(page.locator('section.sheet#sheet')).toHaveAttribute('data-snap', 'full');
  await expect(page.locator('#acc-recents')).toHaveAttribute('open', '');
  await expect(page.locator('#chip-recents')).toHaveAttribute('data-active', '');
});

test('accordions are independent — opening one does not close another', async ({ page }) => {
  await page.goto(BASE);
  await page.waitForFunction(() => !!(window as any).__atlas);
  await page.evaluate(() => document.getElementById('chip-when')?.click());
  await expect(page.locator('#acc-when')).toHaveAttribute('open', '');
  await page.evaluate(() => document.getElementById('chip-goal')?.click());
  // Both should now be open; only the most-recent one is "active"
  await expect(page.locator('#acc-when')).toHaveAttribute('open', '');
  await expect(page.locator('#acc-goal')).toHaveAttribute('open', '');
  await expect(page.locator('#acc-goal')).toHaveAttribute('data-acc-active', '');
  await expect(page.locator('#acc-when')).not.toHaveAttribute('data-acc-active', '');
});

// --- ptv-65m: a trip's params reach the settings controls, not only the plan request ---

const PARAM_TRIP = 'from=-37.78,144.96&to=-37.86,144.92';

/** Answer every plan with one fake itinerary; returns the list of request bodies seen. */
async function fakePlans(page: import('@playwright/test').Page): Promise<Array<Record<string, unknown>>> {
  const bodies: Array<Record<string, unknown>> = [];
  await page.route('**/api/plan', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    bodies.push(JSON.parse(route.request().postData() ?? '{}'));
    await route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        query: {},
        itineraries: [{
          labels: ['recommended'], totalTimeMin: 25, bikeKm: 8, bikeMin: 25,
          trainKm: 0, trainMin: 0, waitMin: 0, transfers: 0,
          legs: [{ mode: 'bike', from: { lat: -37.78, lon: 144.96 }, to: { lat: -37.86, lon: 144.92 }, km: 8, min: 25 }],
        }],
      }),
    });
  });
  return bodies;
}

test('URL load with params: the controls and chips show the shared trip, and a settings tap keeps it', async ({ page }) => {
  const bodies = await fakePlans(page);
  await page.goto(`${BASE}/?${PARAM_TRIP}&mode=bike-only&goal=max-path&arriveBy=08:30&minBikeKm=2&maxBikeKm=25&maxTransfers=2&hillWeight=1.5&minOnPathFraction=0.4&preferBikePath=1`);
  await page.waitForFunction(() => !!(window as any).__atlas);
  await expect(page.locator('#results .itinerary-card')).toHaveCount(1, { timeout: 5000 });
  expect(bodies).toHaveLength(1);
  expect(bodies[0]).toMatchObject({ goal: 'max-path', mode: 'bike-only', arriveBy: '08:30' });

  // The hidden inputs the settings sync reads.
  await expect(page.locator('#param-goal')).toHaveValue('max-path');
  await expect(page.locator('#param-mode')).toHaveValue('bike-only');
  await expect(page.locator('#param-arriveBy')).toHaveValue('08:30');
  await expect(page.locator('#param-depart')).toHaveValue('');
  await expect(page.locator('#param-minBikeKm')).toHaveValue('2');
  await expect(page.locator('#param-maxBikeKm')).toHaveValue('25');
  await expect(page.locator('#param-maxTransfers')).toHaveValue('2');
  await expect(page.locator('#param-hillWeight')).toHaveValue('1.5');
  await expect(page.locator('#param-minOnPathFraction')).toHaveValue('0.4');
  await expect(page.locator('#param-preferBikePath')).toHaveValue('true');

  // The chips.
  await expect(page.locator('#chip-goal-text')).toHaveText('max-path');
  await expect(page.locator('#chip-when-text')).toHaveText('arr 08:30');
  await expect(page.locator('#chip-flags-count')).toHaveText('5');

  // The visible controls.
  await expect(page.locator('input[name="ps-goal"][value="max-path"]')).toBeChecked();
  await expect(page.locator('[data-mode="bike-only"]')).toHaveClass(/is-active/);
  await expect(page.locator('[data-mode="bike-train"]')).not.toHaveClass(/is-active/);
  await expect(page.locator('[data-when="arriveBy"]')).toHaveClass(/is-active/);
  await expect(page.locator('#ps-time')).toHaveValue('08:30');
  await expect(page.locator('#ps-hillWeight')).toHaveValue('1.5');
  await expect(page.locator('#ps-hillWeight-out')).toHaveText('1.5');
  await expect(page.locator('#ps-minOnPath-out')).toHaveText('40%');
  await expect(page.locator('#ps-minBikeKm')).toHaveValue('2');
  await expect(page.locator('#ps-maxBikeKm')).toHaveValue('25');
  await expect(page.locator('[data-transfers="2"]')).toHaveClass(/is-active/);
  await expect(page.locator('#ps-preferBikePath')).toBeChecked();

  // Open a settings chip and close it again without touching anything: the re-plan it
  // fires must still be the shared trip, not the page's defaults.
  await page.evaluate(() => document.getElementById('chip-goal')?.click());
  await expect(page.locator('#acc-goal')).toHaveAttribute('open', '');
  await page.evaluate(() => document.getElementById('chip-goal')?.click());
  await expect.poll(() => bodies.length).toBe(2);
  expect(bodies[1]).toEqual(bodies[0]);
});

test('back button: the controls follow the trip the URL goes back to', async ({ page }) => {
  await fakePlans(page);
  await page.goto(`${BASE}/?${PARAM_TRIP}&goal=day-ride`);
  await page.waitForFunction(() => !!(window as any).__atlas);
  await expect(page.locator('#chip-goal-text')).toHaveText('day-ride');

  // Two more history entries, written without telling the page; going back lands on the middle one.
  await page.evaluate((trip) => {
    history.pushState({}, '', `/?${trip}&goal=max-path&maxTransfers=3`);
    history.pushState({}, '', `/?${trip}`);
  }, PARAM_TRIP);
  await page.goBack();

  await expect(page.locator('#param-goal')).toHaveValue('max-path');
  await expect(page.locator('#chip-goal-text')).toHaveText('max-path');
  await expect(page.locator('input[name="ps-goal"][value="max-path"]')).toBeChecked();
  await expect(page.locator('#param-maxTransfers')).toHaveValue('3');
  await expect(page.locator('[data-transfers="3"]')).toHaveClass(/is-active/);
  await expect(page.locator('[data-transfers="0"]')).not.toHaveClass(/is-active/);

  // And back once more, to the trip the page was loaded with.
  await page.goBack();
  await expect(page.locator('#param-goal')).toHaveValue('day-ride');
  await expect(page.locator('#chip-goal-text')).toHaveText('day-ride');
  await expect(page.locator('#param-maxTransfers')).toHaveValue('0');
  await expect(page.locator('[data-transfers="0"]')).toHaveClass(/is-active/);
});

test('recent trip: tapping it brings its params back into the controls', async ({ page }) => {
  const bodies = await fakePlans(page);
  // Plan a trip with its own params, so it is recorded as a recent trip.
  await page.goto(`${BASE}/?${PARAM_TRIP}&goal=max-path&hillWeight=-1`);
  await page.waitForFunction(() => !!(window as any).__atlas);
  await expect(page.locator('#results .itinerary-card')).toHaveCount(1, { timeout: 5000 });

  // A fresh visit: defaults everywhere, the recent trip listed.
  await page.goto(BASE);
  await page.waitForFunction(() => !!(window as any).__atlas);
  await expect(page.locator('#param-goal')).toHaveValue('commute');
  await expect(page.locator('.recents-row[data-recent]')).toHaveCount(1);

  await page.locator('.recents-row[data-recent="0"]').click();
  await expect(page.locator('#results .itinerary-card')).toHaveCount(1, { timeout: 5000 });
  expect(bodies[bodies.length - 1]).toMatchObject({ goal: 'max-path', hillWeight: -1 });
  await expect(page.locator('#param-goal')).toHaveValue('max-path');
  await expect(page.locator('#chip-goal-text')).toHaveText('max-path');
  await expect(page.locator('input[name="ps-goal"][value="max-path"]')).toBeChecked();
  await expect(page.locator('#param-hillWeight')).toHaveValue('-1');
  await expect(page.locator('#ps-hillWeight')).toHaveValue('-1');
  await expect(page.locator('#chip-flags-count')).toHaveText('1');
});

// --- ptv-3e0: dragging a pin re-plans from where it was dropped ---

test('drag-pin: dropping the origin pin elsewhere fires one new plan from the new spot', async ({ page }) => {
  const bodies = await fakePlans(page);
  await page.goto(`${BASE}/?${PARAM_TRIP}`);
  await page.waitForFunction(() => !!(window as any).__atlas);
  await expect(page.locator('#results .itinerary-card')).toHaveCount(1, { timeout: 5000 });
  expect(bodies).toHaveLength(1);

  // Put the origin in a known clear part of the map (upper middle, away from the pill and
  // the sheet), so the drag starts on the pin and not on something lying over it.
  const start = await page.evaluate(() => {
    const map = (window as any).__atlasMap;
    const size = map.getSize();
    const at = map.containerPointToLatLng([Math.round(size.x / 2), Math.round(size.y * 0.4)]);
    map.setView(at, map.getZoom(), { animate: false });
    return { lat: at.lat, lon: at.lng };
  });
  await page.evaluate((p) => (window as any).__atlas.sm.setState({ origin: p }), start);
  const pin = page.locator('.pin--origin');
  await expect(pin).toBeVisible();
  const box = (await pin.boundingBox())!;
  const from = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const onTop = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.className ?? '', from);
  expect(onTop).toContain('pin--origin');

  // Drag it 90px right and 50px down: east and south.
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + 30, from.y + 15, { steps: 4 });
  await page.mouse.move(from.x + 90, from.y + 50, { steps: 8 });
  await page.mouse.up();

  // One new plan, after the debounce, from the new spot; the destination has not moved.
  await expect.poll(() => bodies.length, { timeout: 5000 }).toBe(2);
  const moved = bodies[1].origin as { lat: number; lon: number };
  expect(moved.lon).toBeGreaterThan(start.lon);
  expect(moved.lat).toBeLessThan(start.lat);
  expect(bodies[1].destination).toEqual(bodies[0].destination);

  // The page agrees with the request: state, and the URL someone would share.
  const state = await page.evaluate(() => (window as any).__atlas.sm.state.origin);
  expect(state.lat).toBeCloseTo(moved.lat, 9);
  expect(state.lon).toBeCloseTo(moved.lon, 9);
  await expect.poll(() => new URL(page.url()).searchParams.get('from')).toBe(
    `${Number(moved.lat.toFixed(5))},${Number(moved.lon.toFixed(5))}`,
  );

  // The debounce settled on one request, not one per mouse move.
  await page.waitForTimeout(600);
  expect(bodies).toHaveLength(2);
});

// --- ptv-bhz: the card's summary line fits a phone ---

test('itinerary card: the full summary line stays inside the card on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await page.route('**/api/plan', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    await route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        query: {},
        itineraries: [{
          labels: ['recommended'], totalTimeMin: 71, bikeKm: 18.4, bikeMin: 30,
          trainKm: 20, trainMin: 34, waitMin: 12, transfers: 1, ascendM: 121, bikeKmOnPath: 13.8,
          legs: [
            { mode: 'bike', from: { lat: -37.78, lon: 144.96 }, to: { lat: -37.8, lon: 144.95 }, km: 5, min: 18 },
            { mode: 'train', from: { lat: -37.8, lon: 144.95 }, to: { lat: -37.84, lon: 144.93 }, routeName: 'Hurstbridge',
              departUtc: '2026-12-22T21:00:00Z', arriveUtc: '2026-12-22T21:34:00Z' },
            { mode: 'bike', from: { lat: -37.84, lon: 144.93 }, to: { lat: -37.86, lon: 144.92 }, km: 3, min: 12 },
          ],
        }],
      }),
    });
  });
  await page.goto(`${BASE}/?${PARAM_TRIP}`);
  const meta = page.locator('#results .itinerary-card__meta');
  await expect(meta).toHaveText(/18\.4\s+km bike ·\s+1\s+transfers ·\s+34\s+min train · 12 min wait · 121 m ↑ · 75% path/);

  const box = await meta.evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const text = range.getBoundingClientRect();
    const own = el.getBoundingClientRect();
    return { scroll: el.scrollWidth, client: el.clientWidth, textRight: text.right, ownRight: own.right };
  });
  // Nothing runs out past the right edge of the line's own box.
  expect(box.scroll).toBeLessThanOrEqual(box.client);
  expect(box.textRight).toBeLessThanOrEqual(box.ownRight + 0.5);

  // No number is split from its unit across lines: each of the six stats is one line high,
  // and the six do not all fit on one line at this width, so the line did wrap between them.
  const stats = await meta.evaluate((el) => {
    const lineHeight = parseFloat(getComputedStyle(el).lineHeight);
    return {
      lineHeight,
      heights: [...el.querySelectorAll('.card-stat')].map((s) => s.getBoundingClientRect().height),
      tops: new Set([...el.querySelectorAll('.card-stat')].map((s) => Math.round(s.getBoundingClientRect().top))).size,
    };
  });
  expect(stats.heights).toHaveLength(6);
  for (const h of stats.heights) expect(h).toBeLessThan(stats.lineHeight * 1.5);
  expect(stats.tops).toBeGreaterThan(1);
});

// --- ptv-cw5: a recent trip's row shows its segments as a thin bar ---

test('recents: a planned trip is listed with a thin segment bar, one cell per leg', async ({ page }) => {
  await page.route('**/api/plan', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    await route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        query: {},
        itineraries: [{
          labels: ['recommended'], totalTimeMin: 71, bikeKm: 8, bikeMin: 30,
          trainKm: 20, trainMin: 34, waitMin: 7, transfers: 0,
          legs: [
            { mode: 'bike', from: { lat: -37.78, lon: 144.96 }, to: { lat: -37.8, lon: 144.95 }, km: 5, min: 18 },
            { mode: 'train', from: { lat: -37.8, lon: 144.95 }, to: { lat: -37.84, lon: 144.93 }, routeName: 'Hurstbridge',
              departUtc: '2026-12-22T21:00:00Z', arriveUtc: '2026-12-22T21:34:00Z' },
            { mode: 'bike', from: { lat: -37.84, lon: 144.93 }, to: { lat: -37.86, lon: 144.92 }, km: 3, min: 12 },
          ],
        }],
      }),
    });
  });
  await page.goto(`${BASE}/?${PARAM_TRIP}`);
  await expect(page.locator('#results .itinerary-card')).toHaveCount(1, { timeout: 5000 });

  // A fresh visit lists the trip in the recents accordion, open at full height.
  await page.goto(BASE);
  await page.waitForFunction(() => !!(window as any).__atlas);
  const bar = page.locator('.recents-row[data-recent="0"] .seg-bar--mini');
  await expect(bar).toBeVisible();
  await expect(bar.locator('.seg')).toHaveCount(3);
  await expect(bar.locator('.seg__min')).toHaveCount(0);

  const shape = await bar.evaluate((el) => {
    const row = el.closest('.recents-row')!.getBoundingClientRect();
    const own = el.getBoundingClientRect();
    const cells = [...el.querySelectorAll('.seg')].map((c) => c.getBoundingClientRect().width);
    return { height: own.height, insideRow: own.left >= row.left && own.right <= row.right, cells };
  });
  // 6px high over all (the page sizes boxes border-box), as the design asks.
  expect(shape.height).toBe(6);
  expect(shape.insideRow).toBe(true);
  // Train (34 min) is the widest cell, then the 18 minute ride, then the 12 minute one.
  expect(shape.cells[1]).toBeGreaterThan(shape.cells[0]);
  expect(shape.cells[0]).toBeGreaterThan(shape.cells[2]);
  expect(shape.cells[2]).toBeGreaterThan(0);
});
