import Fastify, { FastifyBaseLogger, FastifyInstance } from 'fastify';
import fastifyFormbody from '@fastify/formbody';
import qs from 'qs';
import { registerStatic } from './routes/static';
import { registerHealth, nominatimCheck } from './routes/health';
import { registerGeocode } from './routes/geocode';
import { registerPlan, type PlanFn } from './routes/plan';
import { registerPage } from './routes/page';
import { Nominatim } from './nominatim';
import { Photon } from './photon';
import { Cache, makeRedisClient } from './cache';

export type AppOptions = {
  logger?: FastifyBaseLogger | boolean;
  nominatimUrl?: string;
  /** Photon base URL for the search box. null turns it off; unset reads PHOTON_URL. */
  photonUrl?: string | null;
  cache?: Cache | null;
  planFn?: PlanFn;
};

export function createApp(opts: AppOptions = {}): FastifyInstance {
  const app = Fastify({
    logger: opts.logger ?? { level: process.env.LOG_LEVEL ?? 'info' },
  });
  app.register(fastifyFormbody, { parser: (str) => qs.parse(str) });

  const nominatimUrl = opts.nominatimUrl ?? process.env.NOMINATIM_URL ?? 'http://localhost:8094';
  const nominatim = new Nominatim(nominatimUrl);
  // PHOTON_URL unset = Photon off, and the search box matches whole words only (Nominatim).
  const photonUrl = opts.photonUrl !== undefined ? opts.photonUrl : process.env.PHOTON_URL;
  const photon = photonUrl ? new Photon(photonUrl) : undefined;
  const cache = opts.cache !== undefined
    ? opts.cache
    : (() => {
        const c = makeRedisClient(process.env.REDIS_URL);
        return c ? new Cache(c) : null;
      })();

  registerStatic(app);
  registerHealth(app, [nominatimCheck(nominatimUrl)]);
  registerGeocode(app, { nominatim, photon, cache });
  registerPlan(app, { planFn: opts.planFn, nominatim, cache });
  registerPage(app);
  return app;
}

export async function start(opts: { port: number; host: string }): Promise<FastifyInstance> {
  const app = createApp();
  await app.listen({ port: opts.port, host: opts.host });
  return app;
}
