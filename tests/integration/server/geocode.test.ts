import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import RedisMock from 'ioredis-mock';
import { createApp } from '../../../src/server/index';
import { Cache } from '../../../src/server/cache';

// Every ioredis-mock client on the default address shares one store, so what one test caches
// the next would be served.
beforeEach(async () => { await new RedisMock().flushall(); });

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
    ok: true,
    json: async () => [{
      display_name: 'Hurstbridge, Vic',
      lat: '-37.64', lon: '145.19', place_rank: 18,
    }],
  }));
});

describe('GET /api/geocode', () => {
  it('returns JSON when Accept: application/json', async () => {
    const app = createApp({ logger: false, nominatimUrl: 'http://x', cache: null });
    const res = await app.inject({
      method: 'GET', url: '/api/geocode?q=hurst',
      headers: { accept: 'application/json' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().results[0].label).toContain('Hurstbridge');
    await app.close();
  });

  it('returns an HTML fragment when Accept: text/html', async () => {
    const app = createApp({ logger: false, nominatimUrl: 'http://x', cache: null });
    const res = await app.inject({
      method: 'GET', url: '/api/geocode?q=hurst',
      headers: { accept: 'text/html' },
    });
    expect(res.headers['content-type']).toMatch(/text\/html/);
    expect(res.body).toContain('Hurstbridge');
    expect(res.body).toMatch(/data-lat="-37\.64"/);
    await app.close();
  });

  it('returns empty results (200) for q shorter than 3 chars', async () => {
    // Was previously a 400 with Q_TOO_SHORT — that error fragment was sticky in
    // the suggest box on every keypress while typing/deleting under HTMX. Empty
    // 200 lets the dropdown clear cleanly instead.
    const app = createApp({ logger: false, nominatimUrl: 'http://x', cache: null });
    const res = await app.inject({ method: 'GET', url: '/api/geocode?q=hu' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ results: [] });
    await app.close();
  });

  it('returns empty HTML fragment (200) for short q when Accept: text/html', async () => {
    const app = createApp({ logger: false, nominatimUrl: 'http://x', cache: null });
    const res = await app.inject({
      method: 'GET', url: '/api/geocode?q=h',
      headers: { accept: 'text/html' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/html/);
    expect(res.body).toContain('<ul class="geocode-list"');
    expect(res.body).not.toContain('Q_TOO_SHORT');
    await app.close();
  });
});

// ptv-987: Nominatim matches whole words only, so "rosa" never found Rosanna in the search box.
// With a Photon configured the route asks both and merges them (src/server/suggest.ts).
describe('GET /api/geocode with Photon configured', () => {
  const fixture = (name: string) =>
    JSON.parse(readFileSync(join(__dirname, '../../fixtures/geocode', name), 'utf8'));

  type Answer = unknown | 'down' | 'http-500';
  function geocoders(answers: { photon: Answer; nominatim: Answer }) {
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const which = url.startsWith('http://photon') ? 'photon' : 'nominatim';
      calls.push(which);
      const a = answers[which];
      if (a === 'down') throw new TypeError('fetch failed');
      if (a === 'http-500') return { ok: false, status: 500, json: async () => ({}) };
      return { ok: true, json: async () => a };
    }));
    return calls;
  }
  const app = (cache: Cache | null = null) =>
    createApp({ logger: false, nominatimUrl: 'http://nominatim', photonUrl: 'http://photon', cache });
  const get = (a: ReturnType<typeof app>, q: string, accept = 'application/json') =>
    a.inject({ method: 'GET', url: `/api/geocode?q=${encodeURIComponent(q)}`, headers: { accept } });

  it('"rosa" leads with Rosanna, then the whole-word matches', async () => {
    geocoders({ photon: fixture('photon-rosa.json'), nominatim: fixture('nominatim-rosa.json') });
    const a = app();
    const results = (await get(a, 'rosa')).json().results;
    expect(results).toHaveLength(8);
    expect(results[0].label).toMatch(/^Rosanna, City of Banyule/);
    expect(results[0]).toMatchObject({ lat: -37.7396345, lon: 145.0696349, source: 'photon' });
    expect(results[6].label).toMatch(/^Bella Rosa/);
    await a.close();
  });

  it('the list the search box shows has Rosanna as its first row', async () => {
    geocoders({ photon: fixture('photon-rosa.json'), nominatim: fixture('nominatim-rosa.json') });
    const a = app();
    const res = await get(a, 'rosa', 'text/html');
    const firstRow = res.body.match(/<li class="geocode-item"[^>]*>/)![0];
    expect(firstRow).toContain('data-label="Rosanna, City of Banyule, Victoria, Australia"');
    expect(firstRow).toContain('data-lat="-37.7396345"');
    expect(res.body.match(/<li class="geocode-item"/g)).toHaveLength(8);
    await a.close();
  });

  it('puts the place in the named suburb first, as the chat geocoder does', async () => {
    const feature = (name: string, district: string | undefined, lat: number, lon: number, extra = {}) => ({
      type: 'Feature', geometry: { type: 'Point', coordinates: [lon, lat] },
      properties: { name, district, city: 'City of X', state: 'Victoria', country: 'Australia', countrycode: 'AU', osm_key: 'place', osm_value: 'house', ...extra },
    });
    geocoders({
      photon: { features: [
        feature('Little Library', 'Brunswick East', -37.7638, 144.9775),
        feature('St Kilda Library', 'St Kilda', -37.868, 144.9888),
      ] },
      nominatim: [],
    });
    const a = app();
    const results = (await get(a, 'st kilda library')).json().results;
    expect(results.map((r: any) => r.label.split(',')[0])).toEqual(['St Kilda Library', 'Little Library']);
    await a.close();
  });

  it('still answers from Nominatim when Photon is down', async () => {
    geocoders({ photon: 'down', nominatim: fixture('nominatim-rosa.json') });
    const a = app();
    const res = await get(a, 'rosa');
    expect(res.statusCode).toBe(200);
    expect(res.json().results).toHaveLength(8);
    expect(res.json().results[0]).toMatchObject({ source: 'nominatim' });
    await a.close();
  });

  it('still answers from Photon when Nominatim is down', async () => {
    geocoders({ photon: fixture('photon-rosanna.json'), nominatim: 'http-500' });
    const a = app();
    const results = (await get(a, 'rosanna')).json().results;
    expect(results.map((r: any) => r.label.split(',')[0])).toEqual(['Rosanna', 'Rosanna Road', 'Rosanna Street']);
    await a.close();
  });

  it('is an empty list, not an error, when both are down', async () => {
    geocoders({ photon: 'down', nominatim: 'down' });
    const a = app();
    const res = await get(a, 'rosa');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ results: [] });
    await a.close();
  });

  it('asks neither geocoder for a query under three characters', async () => {
    const calls = geocoders({ photon: fixture('photon-rosa.json'), nominatim: [] });
    const a = app();
    expect((await get(a, 'ro')).json()).toEqual({ results: [] });
    expect(calls).toEqual([]);
    await a.close();
  });

  describe('the cache', () => {
    function recordingCache() {
      const client = new RedisMock();
      const ttls: Record<string, number> = {};
      const setex = client.setex.bind(client);
      (client as any).setex = (key: string, ttl: number, value: string) => { ttls[key] = ttl; return setex(key, ttl, value); };
      return { cache: new Cache(client as any), client, ttls };
    }

    it('keeps a merged list for a day and answers the next request from it', async () => {
      const calls = geocoders({ photon: fixture('photon-rosa.json'), nominatim: fixture('nominatim-rosa.json') });
      const { cache, ttls } = recordingCache();
      const a = app(cache);
      const first = (await get(a, 'Rosa')).json();
      const second = (await get(a, 'rosa')).json();
      expect(second).toEqual(first);
      expect(calls.sort()).toEqual(['nominatim', 'photon']);
      expect(ttls).toEqual({ 'ptv:suggest:rosa': 86400 });
      await a.close();
    });

    it('does not read a list cached before Photon was configured', async () => {
      geocoders({ photon: fixture('photon-rosa.json'), nominatim: fixture('nominatim-rosa.json') });
      const { cache } = recordingCache();
      await cache.setex('geocode', 'rosa', 86400, [{ label: 'Rosa Court, Kyneton', lat: -37.2, lon: 144.4, rank: 26 }]);
      const a = app(cache);
      expect((await get(a, 'rosa')).json().results[0].label).toMatch(/^Rosanna, /);
      await a.close();
    });

    it('keeps a list for five minutes only when Photon gave nothing, since it may be down', async () => {
      geocoders({ photon: 'down', nominatim: fixture('nominatim-rosa.json') });
      const { cache, ttls } = recordingCache();
      const a = app(cache);
      await get(a, 'rosa');
      expect(ttls).toEqual({ 'ptv:suggest:rosa': 300 });
      await a.close();
    });

    it('keeps an empty list for five minutes only', async () => {
      geocoders({ photon: { features: [] }, nominatim: [] });
      const { cache, ttls } = recordingCache();
      const a = app(cache);
      await get(a, 'zzzzqq');
      expect(ttls).toEqual({ 'ptv:suggest:zzzzqq': 300 });
      await a.close();
    });
  });
});

describe('GET /api/geocode without Photon', () => {
  it('asks Nominatim only, and answers exactly what it returned', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => [{ display_name: 'Hurstbridge, Vic', lat: '-37.64', lon: '145.19', place_rank: 18 }],
    });
    vi.stubGlobal('fetch', fetchMock);
    const app = createApp({ logger: false, nominatimUrl: 'http://x', photonUrl: null, cache: null });
    const res = await app.inject({ method: 'GET', url: '/api/geocode?q=hurst', headers: { accept: 'application/json' } });
    expect(res.json()).toEqual({ results: [{ label: 'Hurstbridge, Vic', lat: -37.64, lon: 145.19, rank: 18 }] });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toMatch(/^http:\/\/x\/search/);
    await app.close();
  });

  it('keeps an empty Nominatim answer for five minutes, not a day: it also means "Nominatim is down"', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('fetch failed')));
    const client = new RedisMock();
    const ttls: number[] = [];
    const setex = client.setex.bind(client);
    (client as any).setex = (key: string, ttl: number, value: string) => { ttls.push(ttl); return setex(key, ttl, value); };
    const app = createApp({ logger: false, nominatimUrl: 'http://x', photonUrl: null, cache: new Cache(client as any) });
    const res = await app.inject({ method: 'GET', url: '/api/geocode?q=hurst' });
    expect(res.json()).toEqual({ results: [] });
    expect(ttls).toEqual([300]);
    await app.close();
  });
});
