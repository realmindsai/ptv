import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { mergeSuggestions } from '../../../src/server/suggest';
import { parsePhotonFeatures, type PhotonHit } from '../../../src/server/photon';
import type { GeocodeResult } from '../../../src/server/nominatim';

// Recorded 2026-12-22 from the Photon and Nominatim that serve the app (same queries, same
// parameters as the clients send), trimmed to the fields the clients read.
const fixture = (name: string) =>
  JSON.parse(readFileSync(join(__dirname, '../../fixtures/geocode', name), 'utf8'));
const photonFor = (q: string): PhotonHit[] => parsePhotonFeatures(fixture(`photon-${q}.json`));
const nominatimFor = (q: string): GeocodeResult[] =>
  (fixture(`nominatim-${q}.json`) as any[]).map((r) => ({
    label: r.display_name, lat: parseFloat(r.lat), lon: parseFloat(r.lon), rank: r.place_rank,
  }));

const p = (label: string, lat: number, lon: number): PhotonHit => ({ label, lat, lon });
const n = (label: string, lat: number, lon: number, rank = 26): GeocodeResult => ({ label, lat, lon, rank });
const labels = (rows: { label: string }[]) => rows.map((r) => r.label.split(',')[0]);

describe('mergeSuggestions', () => {
  it('"rosa" leads with Rosanna, which only Photon finds, and keeps the Rosa streets (ptv-987)', () => {
    const out = mergeSuggestions(photonFor('rosa'), nominatimFor('rosa'), 8);
    expect(out).toHaveLength(8);
    expect(out[0]).toMatchObject({ source: 'photon' });
    expect(out[0].label).toMatch(/^Rosanna, /);
    // All six of Photon's, then the first two of Nominatim's whole-word matches.
    expect(out.map((r) => r.source)).toEqual([
      'photon', 'photon', 'photon', 'photon', 'photon', 'photon', 'nominatim', 'nominatim',
    ]);
    expect(labels(out).slice(6)).toEqual(['Bella Rosa', 'Rosa Court']);
  });

  it('"rosanna": the suburb both geocoders return appears once, as the Photon row', () => {
    const out = mergeSuggestions(photonFor('rosanna'), nominatimFor('rosanna'), 8);
    expect(labels(out)).toEqual(['Rosanna', 'Rosanna Road', 'Rosanna Street']);
    expect(out.every((r) => r.source === 'photon')).toBe(true);
  });

  it('treats the same street as one place when the two centre points are a block apart', () => {
    // Station Road, Rosanna: Photon and Nominatim put the point about 90 m apart.
    const out = mergeSuggestions(
      [p('Station Road, Rosanna, City of Banyule, Victoria, Australia', -37.7447, 145.0673)],
      [n('Station Road, Rosanna, Melbourne, City of Banyule, Victoria, 3084, Australia', -37.7448, 145.0683)],
      8,
    );
    expect(out).toHaveLength(1);
    expect(out[0].source).toBe('photon');
  });

  it('treats a long street as one place when both name the same suburb for it', () => {
    // Seen live for "flinders st": the two points were on different stretches, over 300 m apart.
    const out = mergeSuggestions(
      [p('Flinders Street, Thornbury, City of Darebin, Victoria, Australia', -37.7560, 145.0080)],
      [n('Flinders Street, Thornbury, Melbourne, City of Darebin, Victoria, 3071, Australia', -37.7561, 145.0150)],
      8,
    );
    expect(out).toHaveLength(1);
    expect(out[0].source).toBe('photon');
  });

  it('keeps the same street name in the next suburb', () => {
    const out = mergeSuggestions(
      [p('Flinders Street, Thornbury, City of Darebin, Victoria, Australia', -37.7560, 145.0080)],
      [n('Flinders Street, Preston, Melbourne, City of Darebin, Victoria, 3072, Australia', -37.7460, 145.0080)],
      8,
    );
    expect(out).toHaveLength(2);
  });

  it('does not match on a shared state alone', () => {
    // Photon's label for a hamlet has no suburb: "Ceres, Victoria, Australia".
    const out = mergeSuggestions(
      [p('Ceres, Victoria, Australia', -38.1697, 144.2758)],
      [n('Ceres, Shire of Somewhere, Victoria, 3999, Australia', -36.5, 146.5, 18)],
      8,
    );
    expect(out).toHaveLength(2);
  });

  it('keeps two places with one name when they are far apart', () => {
    const out = mergeSuggestions(
      [p('Rosa Court, Sunbury, City of Hume, Victoria, Australia', -37.58, 144.72)],
      [n('Rosa Court, Kyneton, Shire of Macedon Ranges, Victoria, 3444, Australia', -37.2283, 144.4795)],
      8,
    );
    expect(out.map((r) => r.source)).toEqual(['photon', 'nominatim']);
  });

  it('treats one point as one place even when the two label it differently', () => {
    // A house: Photon says "150 Carlisle Street", Nominatim says "150, Carlisle Street".
    const out = mergeSuggestions(
      [p('150 Carlisle Street, St Kilda, City of Port Phillip, Victoria, Australia', -37.868, 144.9888)],
      [n('150, Carlisle Street, St Kilda, Melbourne, City of Port Phillip, Victoria, 3182, Australia', -37.868, 144.9888, 30)],
      8,
    );
    expect(out).toHaveLength(1);
  });

  it('shows a label once when Photon returns two stretches of one street', () => {
    const label = 'Carlisle Street, St Kilda, City of Port Phillip, Victoria, Australia';
    const out = mergeSuggestions([p(label, -37.8675, 144.985), p(label, -37.869, 144.995)], [], 8);
    expect(out).toHaveLength(1);
  });

  it('keeps two rows for whole-word matches when Photon alone would fill the list', () => {
    const photon = Array.from({ length: 8 }, (_, i) => p(`Heidelberg ${i}, Victoria, Australia`, -37.75 - i * 0.01, 145.06));
    const nominatim = [
      n('Heide Place, Bulleen, Victoria, Australia', -37.76, 145.08),
      n('Heide Way, Bulleen, Victoria, Australia', -37.761, 145.09),
      n('Heide Museum of Modern Art, Bulleen, Victoria, Australia', -37.757, 145.083, 30),
    ];
    const out = mergeSuggestions(photon, nominatim, 8);
    expect(labels(out)).toEqual([
      'Heidelberg 0', 'Heidelberg 1', 'Heidelberg 2', 'Heidelberg 3', 'Heidelberg 4', 'Heidelberg 5',
      'Heide Place', 'Heide Way',
    ]);
  });

  it('gives Photon the whole list when Nominatim adds nothing', () => {
    const photon = Array.from({ length: 8 }, (_, i) => p(`Brunswick ${i}, Victoria, Australia`, -37.76 - i * 0.01, 144.96));
    expect(mergeSuggestions(photon, [], 8)).toHaveLength(8);
    expect(mergeSuggestions(photon, [n('Brunswick 0, Melbourne, Victoria, Australia', -37.76, 144.96)], 8)
      .every((r) => r.source === 'photon')).toBe(true);
  });

  it('is the Nominatim list, in order, when Photon has nothing', () => {
    const out = mergeSuggestions([], nominatimFor('rosa'), 8);
    expect(out.map((r) => r.source)).toEqual(Array(8).fill('nominatim'));
    expect(labels(out).slice(0, 2)).toEqual(['Bella Rosa', 'Rosa Court']);
    expect(out[0].rank).toBe(22);
  });

  it('is empty when both are empty', () => {
    expect(mergeSuggestions([], [], 8)).toEqual([]);
  });

  it('a list of one is the best Photon row', () => {
    const out = mergeSuggestions(photonFor('rosa'), nominatimFor('rosa'), 1);
    expect(labels(out)).toEqual(['Rosanna']);
  });

  it('carries only what the list needs: label, point, source, and the Nominatim rank', () => {
    const out = mergeSuggestions(photonFor('rosanna'), [n('Elsewhere, Victoria, Australia', -37.1, 144.1, 18)], 8);
    expect(Object.keys(out[0]).sort()).toEqual(['label', 'lat', 'lon', 'source']);
    expect(out[out.length - 1]).toEqual({ label: 'Elsewhere, Victoria, Australia', lat: -37.1, lon: 144.1, rank: 18, source: 'nominatim' });
  });
});
