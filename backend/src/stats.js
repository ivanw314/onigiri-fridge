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

// ── Tests that run while the data comes in ──────────────────────────────────
//
// permutationP's p-value is fair for one look at a fixed amount of data.
// The holdout test (suggestionLog.js) is looked at again and again while it
// runs, and a p-value that's checked every day and acted on the first time
// it dips under 0.05 finds an effect that isn't there far more often than 5%
// of the time. sequentialTest's p-value stays fair however often it's
// looked at: a mixture sequential probability ratio test with a normal
// mixture (Johari, Pekelis and Walsh, "Always valid inference", 2017). At
// every point in the data so far it asks how much better the difference
// between the groups is explained by an effect (of a size around tau) than by
// none, and the p-value is 1 over the most that has ever been. It can only
// go down as data comes in. Simulated on spend data like a fridge's (some
// customers never paying, the odd big order, prices drifting), the chance
// that it ever went under 0.05 with no effect was under 5% over 16,000
// visits. (Allowing for what was in each cart at Pay would get to an answer
// faster, but in the same simulations it went under 0.05 with no effect up
// to 8% of the time, so it isn't done.)

// Units each group needs before the test starts counting: its variance
// estimates are rough before that, and rough ones can mistake chance for an
// effect.
const MIN_EACH = 30;
// tau, the effect size the test is most ready for, as a share of the mean:
// steps like the holdout test's are expected to change spend by a few to a
// few tens of percent.
const TAU_SHARE = 0.1;

function sums() { return { n: 0, y: 0, yy: 0 }; }

// The test's state for groups a and b as they stand: the difference in
// means and the log of the evidence ratio. null when it can't say anything
// yet (no spread in the data, or nothing to scale tau by).
function sequentialStep(a, b, tauShare) {
  const variance = (g) => Math.max(0, (g.yy - (g.y * g.y) / g.n) / (g.n - 1));
  const v   = variance(a) / a.n + variance(b) / b.n;
  const tau = tauShare * Math.abs((a.y + b.y) / (a.n + b.n));
  if (!(v > 0) || !(tau > 0)) return null;
  const t2   = tau * tau;
  const diff = a.y / a.n - b.y / b.n;
  return {
    diff,
    base: b.y / b.n,
    logRatio: 0.5 * Math.log(v / (v + t2)) + (t2 * diff * diff) / (2 * v * (v + t2)),
  };
}

// rows: [{ group: 'a' | 'b', y }] in the order they came in. Returns { p,
// direction, estimate, base, a, b }: p, always valid, null until both groups
// have minEach units (then it starts at 1); direction, the sign of the
// difference when the evidence was at its strongest (what p is about);
// estimate, a's mean y less b's now; base, b's mean now; a and b, the units
// in each.
function sequentialTest(rows, { minEach = MIN_EACH, tauShare = TAU_SHARE } = {}) {
  const a = sums(), b = sums();
  let best = 0;           // the most the log evidence ratio has been
  let direction = 0;
  let last = null;
  for (const r of rows) {
    if (r.group !== 'a' && r.group !== 'b') continue;
    const g = r.group === 'a' ? a : b;
    const y = Number(r.y) || 0;
    g.n++; g.y += y; g.yy += y * y;
    if (a.n < minEach || b.n < minEach) continue;
    const step = sequentialStep(a, b, tauShare);
    if (!step) continue;
    last = step;
    if (step.logRatio > best) { best = step.logRatio; direction = Math.sign(step.diff); }
  }
  const ready = a.n >= minEach && b.n >= minEach;
  return {
    p:        ready ? Math.min(1, Math.exp(-best)) : null,
    direction,
    estimate: last ? last.diff : null,
    base:     last ? last.base : null,
    a: a.n,
    b: b.n,
  };
}

// Complementary error function (Numerical Recipes' erfcc, accurate to about
// 1e-7).
function erfc(x) {
  const z = Math.abs(x);
  const t = 1 / (1 + 0.5 * z);
  const r = t * Math.exp(-z * z - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418 +
    t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))));
  return x >= 0 ? r : 2 - r;
}

// How likely it is for chance alone to put a share of units in a group at
// least as far from `share` as `inGroup` of `total` is (two-sided, normal
// approximation). A tiny value means the assignment isn't working as it
// should (a "sample ratio mismatch"), and nothing the groups show can be
// trusted.
function sampleRatioP(inGroup, total, share) {
  if (!total || share <= 0 || share >= 1) return 1;
  const sd = Math.sqrt(total * share * (1 - share));
  // Continuity correction: counts are whole numbers.
  const z = Math.max(0, Math.abs(inGroup - total * share) - 0.5) / sd;
  return Math.min(1, erfc(z / Math.SQRT2));
}

module.exports = {
  SIGNIFICANT, permutationP, meanDifference, seededRandom,
  MIN_EACH, TAU_SHARE, sequentialTest, sampleRatioP,
};
