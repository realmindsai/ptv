import type { GeocodeResult } from './nominatim';
import type { PhotonHit } from './photon';
import { haversineKm } from '../plan/candidates';

/**
 * One row of the search box's suggestion list. `rank` is Nominatim's place_rank, carried for
 * the rows that came from Nominatim because the route has always returned it.
 */
export type Suggestion = {
  label: string;
  lat: number;
  lon: number;
  rank?: number;
  source: 'photon' | 'nominatim';
};

// Two rows are one place when they sit on the same point, whatever each geocoder calls it
// (Photon "150 Carlisle Street", Nominatim "150, Carlisle Street")...
const SAME_POINT_M = 25;
// ...or when they share a name and are close. The two geocoders each put a street's point
// somewhere along it: Station Road, Rosanna comes back about 90 m apart.
const SAME_NAMED_PLACE_M = 300;
// A long street's two points can be further apart than that. Then the suburb decides: the part
// of a label after the name is the suburb (or, where Photon has none, the council), and one
// street name in one suburb is one street. The distance cap keeps a label with neither, such
// as "Ceres, Victoria, Australia", from matching every Ceres in the state.
const SAME_SUBURB_M = 5000;

// When Photon alone would fill the list, this share of it is kept for what only Nominatim
// found. A whole-word match ("Heide Place" for "heide") was all the box showed before Photon,
// and prefix matches ("Heidelberg ...") must not push every one of them out.
const NOMINATIM_SHARE = 0.25;

const normalise = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const primaryName = (label: string) => normalise(label.split(',')[0]);
const parts = (label: string) => label.split(',').map(normalise).filter(Boolean);

function nameTheSameSuburb(a: Suggestion, b: Suggestion): boolean {
  const [pa, pb] = [parts(a.label), parts(b.label)];
  return pa.length > 1 && pb.length > 1 && (pb.slice(1).includes(pa[1]) || pa.slice(1).includes(pb[1]));
}

function samePlace(a: Suggestion, b: Suggestion): boolean {
  if (normalise(a.label) === normalise(b.label)) return true;
  const metres = haversineKm(a, b) * 1000;
  if (metres <= SAME_POINT_M) return true;
  if (primaryName(a.label) !== primaryName(b.label)) return false;
  return metres <= SAME_NAMED_PLACE_M || (metres <= SAME_SUBURB_M && nameTheSameSuburb(a, b));
}

/** Drop every row that is the same place as a row before it. */
function distinct(rows: Suggestion[], alreadyShown: Suggestion[] = []): Suggestion[] {
  const kept: Suggestion[] = [];
  for (const row of rows) {
    if (![...alreadyShown, ...kept].some((k) => samePlace(k, row))) kept.push(row);
  }
  return kept;
}

/**
 * The suggestion list for a search box backed by two geocoders (ptv-987).
 *
 * Nominatim matches whole words: "rosa" finds Rosa Street and never Rosanna. Photon matches
 * as you type and ranks near Melbourne, so its rows lead, in the order given (the caller has
 * already post-ranked them). Nominatim's rows follow, minus the places Photon already listed.
 */
export function mergeSuggestions(
  photon: PhotonHit[],
  nominatim: GeocodeResult[],
  limit: number,
): Suggestion[] {
  const typeahead = distinct(
    photon.map((h) => ({ label: h.label, lat: h.lat, lon: h.lon, source: 'photon' as const })),
  );
  const wholeWord = distinct(
    nominatim.map((r) => ({ label: r.label, lat: r.lat, lon: r.lon, rank: r.rank, source: 'nominatim' as const })),
    typeahead,
  );
  const kept = Math.min(wholeWord.length, Math.floor(limit * NOMINATIM_SHARE));
  return [...typeahead.slice(0, Math.max(0, limit - kept)), ...wholeWord].slice(0, limit);
}
