import { describe, it, expect } from 'vitest';
import Fastify from 'fastify';
import { registerHealth, openRouterCheck } from '../../../src/chat/routes/health';
import { endPool } from '../../../src/chat/log/pool';
import { createChatApp } from '../../../src/chat/server';
import { NOOP_LOGGER } from '../../../src/chat/log/types';

describe('GET /healthz', () => {
  it('returns ok with uptime', async () => {
    const app = Fastify({ logger: false });
    registerHealth(app);
    const res = await app.inject({ method: 'GET', url: '/healthz' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe('ok');
    expect(typeof body.uptime).toBe('number');
    await app.close();
  });
});

describe('createChatApp', () => {
  it('creates an app with /healthz wired', async () => {
    const app = createChatApp({ logger: false, chatLogger: NOOP_LOGGER });
    const res = await app.inject({ method: 'GET', url: '/healthz' });
    expect(res.statusCode).toBe(200);
    await app.close();
  });
});

describe('POST /api/chat', () => {
  it('streams events from a fake runTurn', async () => {
    const fakeRunTurn = async function* () {
      yield { type: 'turn_start' };
      yield { type: 'text_delta', delta: 'hi' };
      yield { type: 'turn_end' };
    };
    const app = createChatApp({
      logger: false,
      chatLogger: NOOP_LOGGER,
      runTurnFn: fakeRunTurn as any,
      buildTools: () => ({}) as any,
    });
    const res = await app.inject({
      method: 'POST',
      url: '/api/chat',
      payload: { messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/event-stream/);
    expect(res.body).toContain(`data: {"type":"turn_start"}\n\n`);
    expect(res.body).toContain(`data: {"type":"text_delta","delta":"hi"}\n\n`);
    expect(res.body).toContain(`data: {"type":"turn_end"}\n\n`);
    await app.close();
  });

  it('emits an emit-fired path_add event via ctx.emit even when runTurn does not yield it', async () => {
    // Tools fire path_add via ctx.emit (side-channel); runTurn never yields one itself.
    // Confirm that ctx.emit threads through to the SSE response.
    const fakeRunTurn = async function* ({}: any, opts: any) {
      opts.tools.geocode?.(); // call a "tool" that emits via ctx
      yield { type: 'turn_end' };
    };
    const app = createChatApp({
      logger: false,
      chatLogger: NOOP_LOGGER,
      runTurnFn: fakeRunTurn as any,
      buildTools: (ctx) => ({
        // Each "tool" here is just a function for the test; in production it's a {handler} bag.
        geocode: () => ctx.emit({
          type: 'path_add', pathId: 'p1', label: 'demo', color: '#fff',
          itinerary: { legs: [] } as any,
        }),
      }) as any,
    });
    const res = await app.inject({
      method: 'POST',
      url: '/api/chat',
      payload: { messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(res.body).toContain(`"type":"path_add"`);
    await app.close();
  });
});

describe('createChatApp default buildTools', () => {
  it('builds all five tools from a ctx', async () => {
    const app = createChatApp({
      logger: false,
      chatLogger: NOOP_LOGGER,
      runTurnFn: async function*({}: any, opts: any) {
        const names = Object.keys(opts.tools);
        yield { type: 'text_delta', delta: names.sort().join(',') };
        yield { type: 'turn_end' };
      } as any,
      // intentionally NOT passing buildTools — default should kick in
    });
    const res = await app.inject({
      method: 'POST', url: '/api/chat',
      payload: { messages: [] },
    });
    expect(res.body).toMatch(/bike_route,geocode,nearby_stops,plan,schedule,search_stops/);
    await app.close();
  });
});

describe('GET /', () => {
  it('serves the SPA shell', async () => {
    const app = createChatApp({ logger: false, chatLogger: NOOP_LOGGER });
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/html/);
    expect(res.body).toContain('<div id="map"');
    await app.close();
  });

  it('serves static bundle at /static/app.js', async () => {
    const app = createChatApp({ logger: false, chatLogger: NOOP_LOGGER });
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/static/app.js' });
    expect(res.statusCode).toBe(200);
    await app.close();
  });
});

// Real dependencies, no stubs: proves the /key call and the privilege query
// actually work against OpenRouter and the ptv_chat database.
describe.skipIf(!process.env.OPENROUTER_API_KEY || !process.env.PTV_CHAT_PG_URL)('GET /readyz (live deps)', () => {
  it('is 200 with the configured OpenRouter key and logging role', async () => {
    const app = createChatApp({ logger: false, chatLogger: NOOP_LOGGER });
    const res = await app.inject({ method: 'GET', url: '/readyz' });
    expect(res.json()).toEqual({
      status: 'ready',
      checks: { openrouter: { ok: true }, logging: { ok: true }, graphhopper: { ok: true } },
    });
    expect(res.statusCode).toBe(200);
    await app.close();
    await endPool();
  });

  it('openRouterCheck reports 401 for a key OpenRouter does not know', async () => {
    const res = await openRouterCheck({ apiKey: 'sk-or-v1-not-a-real-key' }).run();
    expect(res).toEqual({ ok: false, reason: 'openrouter /key returned 401' });
  });
});
