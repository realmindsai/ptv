import { FastifyInstance } from 'fastify';
import { Nominatim, GeocodeResult } from '../nominatim';
import type { Photon } from '../photon';
import { rankPhotonHits } from '../photon_rank';
import { mergeSuggestions, type Suggestion } from '../suggest';
import { Cache } from '../cache';
import { render } from '../render';

const DAY_S = 86400;
// A list that may be short because a geocoder was down. Both clients turn a failed call into
// an empty answer, so "nothing matched" and "it did not answer" look the same from here, and
// keeping either for a day would hide a recovered geocoder until tomorrow.
const DOUBTFUL_S = 300;

export function registerGeocode(
  app: FastifyInstance,
  deps: { nominatim: Nominatim; photon?: Photon; cache: Cache | null },
): void {
  app.get<{ Querystring: { q?: string; limit?: string } }>('/api/geocode', async (req, reply) => {
    const q = (req.query.q ?? '').trim();
    const accept = req.headers.accept ?? '';
    // Too-short queries should clear the suggest box, not surface an error
    // banner that sticks until the next valid response. Return an empty list.
    if (q.length < 3) {
      if (accept.includes('text/html')) {
        reply.type('text/html; charset=utf-8');
        return render('geocode-suggest.html', { results: [] });
      }
      return { results: [] };
    }
    const limit = Math.min(20, parseInt(req.query.limit ?? '8', 10) || 8);

    const cacheKey = q.toLowerCase();
    // Lists merged with Photon are kept apart from Nominatim-only ones, so turning Photon on
    // does not serve yesterday's Nominatim-only list for a day.
    const cacheNs = deps.photon ? 'suggest' : 'geocode';
    let results = await deps.cache?.get<Array<GeocodeResult | Suggestion>>(cacheNs, cacheKey) ?? null;
    if (!results) {
      let doubtful: boolean;
      if (deps.photon) {
        // Photon completes a partial word and Nominatim does not: "rosa" finds Rosanna only
        // through Photon (ptv-987). See ../suggest.ts for how the two lists are merged.
        const [photonHits, nominatimHits] = await Promise.all([
          deps.photon.search(q, limit),
          deps.nominatim.search(q, limit),
        ]);
        results = mergeSuggestions(rankPhotonHits(q, photonHits).hits, nominatimHits, limit);
        doubtful = photonHits.length === 0;
      } else {
        results = await deps.nominatim.search(q, limit);
        doubtful = false;
      }
      const ttl = doubtful || results.length === 0 ? DOUBTFUL_S : DAY_S;
      await deps.cache?.setex(cacheNs, cacheKey, ttl, results);
    }

    if (accept.includes('text/html')) {
      reply.type('text/html; charset=utf-8');
      return render('geocode-suggest.html', { results });
    }
    return { results };
  });
}
