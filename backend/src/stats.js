'use strict';
// Whether a difference on the Insights tab is likely real or could be chance,
// by permutation: shuffle which side each day (or order) is on, many times,
// and see how often the shuffled difference is at least as big as the real
// one. That share is the p-value; under SIGNIFICANT, the difference is
// unlikely to be chance.
//
// Days are only ever shuffled among days of the same weekday (a stratum),
// the way the comparisons themselves are made, so a run of busy Fridays
// can't pass for an effect. The shuffles are random but seeded: the same
// data always gives the same answer, so a * doesn't come and go between
// refreshes.

const SIGNIFICANT = 0.05;
// Shuffles per test: as many as fit in WORK (a day or order handled once per
// shuffle is one unit), between MIN_SHUFFLES and MAX_SHUFFLES, so a test
// over a year of orders doesn't hold up the server. Fewer shuffles only make
// the p-value coarser, never too small: (matches + 1) / (shuffles + 1) is a
// fair p-value for any number of them, and 200 still resolves down to 0.005.
const MAX_SHUFFLES = 4000;
const MIN_SHUFFLES = 200;
const WORK = 250000;
// Stop once this many shuffles have matched the real difference: by then it
// clearly could be chance, and the rest would only refine how clearly
// (Besag and Clifford's sequential test). Keeps the usual case quick.
const ENOUGH_MATCHES = 40;
const SEED = 0x5eed;

// A small seeded random number generator (mulberry32): numbers in [0, 1).
function seededRandom(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Two-sided p-value for stat, a difference that's 0 when nothing's going on.
// labels: one per unit (day or order), e.g. 'a' / 'b' or a band number.
// strata: one key per unit; labels are only shuffled among units with the
//   same key, and a null key keeps its unit's label where it is.
// stat(labels): the difference for a labelling, or null if there's none.
// null when the real labelling has no difference to test.
function permutationP(labels, strata, stat) {
  const observed = stat(labels);
  if (observed === null || !Number.isFinite(observed)) return null;
  const groups = new Map();
  strata.forEach((key, i) => {
    if (key === null) return;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(i);
  });
  // Only groups with more than one kind of label can change anything.
  const movable = [...groups.values()].filter((g) => new Set(g.map((i) => labels[i])).size > 1);
  if (!movable.length) return 1;

  const shuffles = Math.max(MIN_SHUFFLES, Math.min(MAX_SHUFFLES, Math.floor(WORK / labels.length)));
  const random = seededRandom(SEED);
  const work   = labels.slice();
  // A hair under the real value, so floating-point noise in a shuffle that
  // gives exactly the same split still counts as a match.
  const bar    = Math.abs(observed) * (1 - 1e-9) - 1e-12;
  let matches  = 0;
  for (let k = 1; k <= shuffles; k++) {
    // Fisher–Yates within each group. Shuffling the last shuffle again is as
    // good as starting from the real labels: each is a uniform shuffle.
    for (const g of movable) {
      for (let i = g.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        const t = work[g[i]]; work[g[i]] = work[g[j]]; work[g[j]] = t;
      }
    }
    const v = stat(work);
    if (v !== null && Number.isFinite(v) && Math.abs(v) >= bar && ++matches >= ENOUGH_MATCHES) return matches / k;
  }
  return (matches + 1) / (shuffles + 1);
}

// Mean of the 'a' units' values minus the mean of the 'b' units'.
function meanDifference(values) {
  return (labels) => {
    let sa = 0, na = 0, sb = 0, nb = 0;
    for (let i = 0; i < labels.length; i++) {
      if (labels[i] === 'a') { sa += values[i]; na++; } else if (labels[i] === 'b') { sb += values[i]; nb++; }
    }
    return na && nb ? sa / na - sb / nb : null;
  };
}

module.exports = { SIGNIFICANT, permutationP, meanDifference, seededRandom };
