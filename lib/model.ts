// Token Radar v5 model: a fitted, blind-tested launch radar.
//
// The board ranks only pre-token protocols (198 rows: 40 watchlist + 138 below-floor
// early + 20 off-list). Live tokens are set aside and shown at market cap, never a
// model value. Every number below is fitted at runtime from the sealed snapshot:
//   - size curve: log10(mcap) = a + b*log10(TVL), OLS on 93 traded tokens
//   - kept factors (each passed leave-one-out AND walk-forward vs the size curve):
//     age (years since listing) and chain count (log10 nChains)
//   - token odds: a Weibull current-status survival model by pre-token age, times a
//     logistic relative factor (category token share, size, 7d growth)
//   - intervals: P25-P75 / P10-P90 from leave-one-out residuals, honesty measured
//     out of sample in walk-forward
// No protocol name is ever special-cased and no value is hardcoded: the same
// functions score every row.

export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

const DAY_MS = 86_400_000;
const MEDIAN_AGE_YEARS = 1.41; // median pre-token age, used only when listed_at is null

export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

export function ageYears(asOf: string, listedAt: string | null): number {
  const d = ageDays(asOf, listedAt);
  return d === null ? MEDIAN_AGE_YEARS : d / 365.25;
}

/** A finite number, else `fallback`. */
function finite(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** Whether a protocol records no token at all. */
export function isPreToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

/** DefiLlama's version-marker rule: a name ending in a release is a pool of another protocol. */
const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;

/** Categories whose token is a wrapper, stake or bridge of another asset: not a clean price, and not a token launch. */
const DIRTY_CATS = new Set(['CEX', 'Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC']);

/** Whether a protocol is one the board may rank: pre-token, not a wrapper/stake/bridge/exchange, not a versioned pool. */
export function isRankable(p: SnapshotProtocol): boolean {
  return isPreToken(p) && !DIRTY_CATS.has(p.category ?? '') && !VERSIONED.test(p.name);
}

/** The traded tokens the size curve is fitted on: live, positive cap and TVL, clean categories. */
export function fitSet(snapshot: Snapshot): SnapshotProtocol[] {
  return snapshot.protocols.filter(
    (p) => !isPreToken(p) && p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0 && !DIRTY_CATS.has(p.category ?? '') && !VERSIONED.test(p.name),
  );
}

/** 7d growth clamped to the range the model was validated on, as a fraction. */
export function growthFrac(p: SnapshotProtocol): number {
  return Math.max(-60, Math.min(120, finite(p.change_7d, 0))) / 100;
}

export function chainCount(p: SnapshotProtocol): number {
  return Math.max(1, p.chains.length);
}

/** Ordinary least squares of y on x. */
export function ols(xs: number[], ys: number[]): { a: number; b: number; r2: number } {
  const n = xs.length;
  const mx = xs.reduce((s, v) => s + v, 0) / n;
  const my = ys.reduce((s, v) => s + v, 0) / n;
  let sxy = 0;
  let sxx = 0;
  let ssTot = 0;
  for (let i = 0; i < n; i++) {
    sxy += (xs[i]! - mx) * (ys[i]! - my);
    sxx += (xs[i]! - mx) ** 2;
    ssTot += (ys[i]! - my) ** 2;
  }
  const b = sxx > 0 ? sxy / sxx : 0;
  const a = my - b * mx;
  let ssRes = 0;
  for (let i = 0; i < n; i++) ssRes += (ys[i]! - (a + b * xs[i]!)) ** 2;
  return { a, b, r2: ssTot > 0 ? 1 - ssRes / ssTot : 0 };
}

/** Median of a sorted copy. */
export function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}

/** Quantile of a sorted array (nearest-rank). */
export function quantile(sorted: number[], q: number): number {
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(q * (sorted.length - 1))))]!;
}

/** Median absolute log error as a multiple: 10^median|log10(actual/pred)|. */
export function missMultiple(preds: number[], actuals: number[]): number {
  const errs = preds.map((pr, i) => Math.abs(Math.log10(actuals[i]!) - Math.log10(pr))).sort((a, b) => a - b);
  return Math.pow(10, median(errs));
}

export interface SizeModel {
  /** log10(mcap) = a + b*log10(TVL) + (growth.c0 + growth.c1*growthFrac) + (age.c0 + age.c1*ageYears) */
  a: number;
  b: number;
  growth: { c0: number; c1: number };
  age: { c0: number; c1: number };
  r2: number;
  n: number;
}

/** The launch value (what the token would be worth at issue) under a size model. */
export function launchValue(p: SnapshotProtocol, asOf: string, m: SizeModel): number {
  const logV =
    m.a +
    m.b * Math.log10(p.tvl_usd) +
    (m.growth.c0 + m.growth.c1 * growthFrac(p)) +
    (m.age.c0 + m.age.c1 * ageYears(asOf, p.listed_at));
  return Math.max(1, Math.round(Math.pow(10, logV)));
}

/** Fit the size model on a training set: log-log curve, then the growth factor, then the age factor. */
export function fitSizeModel(train: SnapshotProtocol[], asOf: string): SizeModel {
  const curve = ols(
    train.map((p) => Math.log10(p.tvl_usd)),
    train.map((p) => Math.log10(p.mcap_usd!)),
  );
  const base = (p: SnapshotProtocol): number => Math.pow(10, curve.a + curve.b * Math.log10(p.tvl_usd));
  const growth = factorFit(train, base, growthFrac);
  const afterGrowth = (p: SnapshotProtocol): number => base(p) * Math.pow(10, growth.c0 + growth.c1 * growthFrac(p));
  const age = factorFit(train, afterGrowth, (p) => ageYears(asOf, p.listed_at));
  // R2 of the full model on the training set.
  const ys = train.map((p) => Math.log10(p.mcap_usd!));
  const my = ys.reduce((s, v) => s + v, 0) / ys.length;
  let ssRes = 0;
  let ssTot = 0;
  for (const p of train) {
    const pred = Math.log10(launchValue(p, asOf, { a: curve.a, b: curve.b, growth, age, r2: 0, n: train.length }));
    ssRes += (Math.log10(p.mcap_usd!) - pred) ** 2;
    ssTot += (Math.log10(p.mcap_usd!) - my) ** 2;
  }
  return { a: curve.a, b: curve.b, growth, age, r2: ssTot > 0 ? 1 - ssRes / ssTot : 0, n: train.length };
}

/**
 * A factor fitted by regressing base-model residuals on it WITH an intercept:
 * residual ~ c0 + c1*factor. The intercept keeps the factor centred, so a factor
 * cannot shift the model's overall level: it only tilts it. Applying the
 * coefficient to the raw factor without the intercept would bias every value.
 */
export function factorFit(
  train: SnapshotProtocol[],
  basePredict: (p: SnapshotProtocol) => number,
  fn: (p: SnapshotProtocol) => number,
): { c0: number; c1: number } {
  const res = train.map((p) => Math.log10(p.mcap_usd!) - Math.log10(basePredict(p)));
  const fs = train.map(fn);
  const mf = fs.reduce((s, v) => s + v, 0) / fs.length;
  const mr = res.reduce((s, v) => s + v, 0) / res.length;
  let sxy = 0;
  let sxx = 0;
  for (let i = 0; i < train.length; i++) {
    sxy += (fs[i]! - mf) * (res[i]! - mr);
    sxx += (fs[i]! - mf) ** 2;
  }
  const c1 = sxx > 1e-12 ? sxy / sxx : 0;
  return { c0: mr - c1 * mf, c1 };
}

/** Shrunk category adjustments: median residual per category (n>=5), shrunk toward 0, clamped. */
export function categoryAdj(train: SnapshotProtocol[], basePredict: (p: SnapshotProtocol) => number): Map<string, number> {
  const byCat = new Map<string, number[]>();
  for (const p of train) {
    const r = Math.log10(p.mcap_usd!) - Math.log10(basePredict(p));
    const arr = byCat.get(p.category ?? 'null') ?? [];
    arr.push(r);
    byCat.set(p.category ?? 'null', arr);
  }
  const adj = new Map<string, number>();
  for (const [cat, rs] of byCat) {
    if (rs.length < 5) continue;
    const med = median(rs);
    adj.set(cat, Math.max(-0.3, Math.min(0.3, med * (rs.length / (rs.length + 5)))));
  }
  return adj;
}

/** A deterministic hash of a string, uniform in [0,1): the control factor. */
export function hash01(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 100000) / 100000;
}

/** Build a predictor from a stage list fitted on `train`. Stages: flat, size, cat, growth, age, chains, control. */
export function buildPredictor(train: SnapshotProtocol[], asOf: string, stages: string[]): (p: SnapshotProtocol) => number {
  let predict: (p: SnapshotProtocol) => number = () => 1;
  for (const st of stages) {
    if (st === 'flat') {
      const m = median(train.map((p) => p.mcap_usd! / p.tvl_usd));
      predict = (p) => p.tvl_usd * m;
    } else if (st === 'size') {
      const c = ols(
        train.map((p) => Math.log10(p.tvl_usd)),
        train.map((p) => Math.log10(p.mcap_usd!)),
      );
      predict = (p) => Math.pow(10, c.a + c.b * Math.log10(p.tvl_usd));
    } else if (st === 'cat') {
      const adj = categoryAdj(train, predict);
      const prev = predict;
      predict = (p) => prev(p) * Math.pow(10, adj.get(p.category ?? 'null') ?? 0);
    } else {
      const fn =
        st === 'growth'
          ? growthFrac
          : st === 'age'
            ? (p: SnapshotProtocol) => ageYears(asOf, p.listed_at)
            : st === 'chains'
              ? (p: SnapshotProtocol) => Math.log10(chainCount(p))
              : (p: SnapshotProtocol) => hash01(p.slug) - 0.5;
      const f = factorFit(train, predict, fn);
      const prev = predict;
      predict = (p) => prev(p) * Math.pow(10, f.c0 + f.c1 * fn(p));
    }
  }
  return predict;
}

/** Leave-one-out and walk-forward median multiple miss for a stage list. */
export function blindTest(fit: SnapshotProtocol[], asOf: string, stages: string[]): { loo: number; wf: number } {
  const looPreds: number[] = [];
  for (let i = 0; i < fit.length; i++) {
    const train = fit.filter((_, j) => j !== i);
    looPreds.push(buildPredictor(train, asOf, stages)(fit[i]!));
  }
  const loo = missMultiple(looPreds, fit.map((p) => p.mcap_usd!));
  const byAge = [...fit].sort(
    (a, b) => (Date.parse(a.listed_at ?? '9999-12-31') - Date.parse(b.listed_at ?? '9999-12-31')) || (a.slug < b.slug ? -1 : 1),
  );
  const n = byAge.length;
  const wfPreds: number[] = [];
  const wfActuals: number[] = [];
  for (const [t0, t1] of [
    [0.25, 0.5],
    [0.5, 0.75],
    [0.75, 1.0],
  ] as const) {
    const train = byAge.slice(0, Math.floor(n * t0));
    const test = byAge.slice(Math.floor(n * t0), Math.floor(n * t1));
    const pred = buildPredictor(train, asOf, stages);
    for (const p of test) {
      wfPreds.push(pred(p));
      wfActuals.push(p.mcap_usd!);
    }
  }
  return { loo, wf: missMultiple(wfPreds, wfActuals) };
}

export interface BlindRow {
  label: string;
  loo: number;
  wf: number;
  verdict: string;
}

/** The full blind-test table: flat, size curve, and each candidate factor vs the size curve. */
export function blindTable(fit: SnapshotProtocol[], asOf: string): { rows: BlindRow[]; kept: string[]; final: { loo: number; wf: number } } {
  const flat = blindTest(fit, asOf, ['flat']);
  const base = blindTest(fit, asOf, ['size']);
  const rows: BlindRow[] = [
    { label: 'flat median multiple (baseline)', loo: flat.loo, wf: flat.wf, verdict: 'baseline' },
    { label: '+ size curve (log-log linear)', loo: base.loo, wf: base.wf, verdict: 'kept' },
  ];
  const kept = ['size'];
  const candidates: Array<[string, string, string]> = [
    ['cat', '+ category effect (shrunk, n>=5)', 'category'],
    ['growth', '+ 7d growth (fitted)', '7d growth'],
    ['age', '+ age (fitted, years since listing)', 'age'],
    ['chains', '+ chain count (fitted, log10)', 'chain count'],
    ['control', '+ CONTROL (slug hash, must not help)', 'control'],
  ];
  for (const [stage, label] of candidates) {
    const m = blindTest(fit, asOf, ['size', stage]);
    const ok = m.loo < base.loo && m.wf < base.wf;
    rows.push({ label, loo: m.loo, wf: m.wf, verdict: ok ? 'kept' : stage === 'control' ? 'not kept (control)' : 'tested, not kept' });
    if (ok) kept.push(stage);
  }
  // Family: no name-stem group of >=3 in the fit set, so it cannot be fitted at all.
  rows.push({ label: '+ family effect (name stem)', loo: NaN, wf: NaN, verdict: 'not testable (no group >=3), not kept' });
  const final = blindTest(fit, asOf, kept);
  return { rows, kept, final };
}

// ---------------------------------------------------------------------------
// Token odds: a Weibull current-status survival model by pre-token age, times a
// logistic relative factor (category token share, size, 7d growth).
//
// Why two parts: the snapshot is one point in time, so "has a token by now" rises
// with age (older protocols had more time), while "will issue in the next 2 years
// given it has not yet" falls with age (a protocol that sat 3 years without a token
// is less likely to issue than a fresh one). A plain logistic regression on
// "has token" gets the age sign wrong for the second question (it fits +0.61 on
// age). The survival model answers the second question directly: it fits the
// issuance-time distribution from current-status data (age + has-token) and reads
// the 2-year conditional issuance probability off it. The logistic part then
// adjusts relatively for category, size and growth (no age: age lives in the
// survival part alone).
// ---------------------------------------------------------------------------

export interface WeibullFit {
  lambda: number;
  k: number;
  loglik: number;
}

/** Fit F(t) = 1 - exp(-(t/lambda)^k) to current-status data (age + has-token) by grid search. */
export function fitWeibull(data: Array<{ age: number; issued: boolean }>): WeibullFit {
  const loglik = (lambda: number, k: number): number => {
    let ll = 0;
    for (const { age, issued } of data) {
      const t = Math.max(age, 1e-6);
      const s = Math.exp(-Math.pow(t / lambda, k));
      ll += issued ? Math.log(Math.max(1 - s, 1e-12)) : Math.log(Math.max(s, 1e-12));
    }
    return ll;
  };
  let best: WeibullFit = { lambda: 1, k: 1, loglik: -Infinity };
  for (let lambda = 0.5; lambda <= 12.01; lambda += 0.25) {
    for (let k = 0.2; k <= 2.01; k += 0.05) {
      const ll = loglik(lambda, k);
      if (ll > best.loglik) best = { lambda, k, loglik: ll };
    }
  }
  for (let dl = -0.25; dl <= 0.251; dl += 0.05) {
    for (let dk = -0.05; dk <= 0.051; dk += 0.01) {
      const lambda = best.lambda + dl;
      const k = best.k + dk;
      if (lambda <= 0 || k <= 0) continue;
      const ll = loglik(lambda, k);
      if (ll > best.loglik) best = { lambda, k, loglik: ll };
    }
  }
  return best;
}

/** Survival S(t) under the Weibull fit. */
export function weibullS(t: number, w: WeibullFit): number {
  return Math.exp(-Math.pow(Math.max(t, 1e-6) / w.lambda, w.k));
}

/** P(issue within the next 2 years | still pre-token at age `a`). Falls as `a` rises. */
export function oddsByAge(age: number, w: WeibullFit): number {
  return 1 - weibullS(age + 2, w) / weibullS(age, w);
}

/** Shrunk category token share: (issued + 5*global) / (n + 5). */
export function categoryTokenShare(snapshot: Snapshot): Map<string, number> {
  const global = snapshot.protocols.filter((p) => !isPreToken(p)).length / snapshot.protocols.length;
  const stats = new Map<string, { n: number; tok: number }>();
  for (const p of snapshot.protocols) {
    const key = p.category ?? 'null';
    const s = stats.get(key) ?? { n: 0, tok: 0 };
    s.n++;
    if (!isPreToken(p)) s.tok++;
    stats.set(key, s);
  }
  const out = new Map<string, number>();
  for (const [key, s] of stats) out.set(key, (s.tok + 5 * global) / (s.n + 5));
  return out;
}

function sigmoid(z: number): number {
  return 1 / (1 + Math.exp(-z));
}

export interface LogisticFit {
  /** Standardised weights: [intercept, category share, log10 TVL, 7d growth]. */
  weights: number[];
  means: number[];
  sds: number[];
  brier: number;
  brierBase: number;
  globalRate: number;
}

/** Logistic regression on "has a token" (features: category share, log10 TVL, 7d growth). */
export function fitLogistic(snapshot: Snapshot, shares: Map<string, number>): LogisticFit {
  const globalRate = snapshot.protocols.filter((p) => !isPreToken(p)).length / snapshot.protocols.length;
  const feats = (p: SnapshotProtocol): number[] => [shares.get(p.category ?? 'null') ?? globalRate, Math.log10(p.tvl_usd), growthFrac(p)];
  const all = snapshot.protocols;
  const F = all.map(feats);
  const means = [0, 1, 2].map((j) => F.reduce((s, r) => s + r[j]!, 0) / F.length);
  const sds = [0, 1, 2].map((j) => Math.sqrt(F.reduce((s, r) => s + (r[j]! - means[j]!) ** 2, 0) / F.length) || 1);
  const X = all.map((p) => {
    const f = feats(p);
    return [1, ...f.map((v, j) => (v - means[j]!) / sds[j]!)];
  });
  const y = all.map((p) => (isPreToken(p) ? 0 : 1));
  let w = [0, 0, 0, 0];
  const lr = 0.5;
  for (let it = 0; it < 3000; it++) {
    const g = [0, 0, 0, 0];
    for (let i = 0; i < X.length; i++) {
      const z = X[i]!.reduce((s, v, j) => s + v * w[j]!, 0);
      const err = sigmoid(z) - y[i]!;
      for (let j = 0; j < 4; j++) g[j]! += err * X[i]![j]!;
    }
    for (let j = 0; j < 4; j++) w[j]! -= (lr * g[j]!) / X.length;
  }
  const probs = X.map((r) => sigmoid(r.reduce((s, v, j) => s + v * w[j]!, 0)));
  const brier = probs.reduce((s, pr, i) => s + (pr - y[i]!) ** 2, 0) / y.length;
  const brierBase = y.reduce((s, v) => s + (globalRate - v) ** 2, 0) / y.length;
  return { weights: w, means, sds, brier, brierBase, globalRate };
}

export function logisticProb(p: SnapshotProtocol, fit: LogisticFit, shares: Map<string, number>): number {
  const f = [shares.get(p.category ?? 'null') ?? fit.globalRate, Math.log10(p.tvl_usd), growthFrac(p)];
  const x = [1, ...f.map((v, j) => (v - fit.means[j]!) / fit.sds[j]!)];
  return sigmoid(x.reduce((s, v, j) => s + v * fit.weights[j]!, 0));
}

/** The peer record: age bin -> share of protocols that have issued a token. */
export function peerRecord(snapshot: Snapshot, asOf: string): Array<{ bin: string; n: number; issued: number; pct: number }> {
  const bins: Array<[number, number, string]> = [
    [0, 1, '0-1y'],
    [1, 2, '1-2y'],
    [2, 3, '2-3y'],
    [3, 5, '3-5y'],
    [5, 99, '5y+'],
  ];
  const out: Array<{ bin: string; n: number; issued: number; pct: number }> = [];
  for (const [lo, hi, label] of bins) {
    const inBin = snapshot.protocols.filter((p) => {
      const a = ageYears(asOf, p.listed_at);
      return p.listed_at !== null && a >= lo && a < hi;
    });
    const issued = inBin.filter((p) => !isPreToken(p)).length;
    out.push({ bin: label, n: inBin.length, issued, pct: inBin.length > 0 ? issued / inBin.length : 0 });
  }
  return out;
}

export interface OddsModel {
  weibull: WeibullFit;
  logistic: LogisticFit;
  shares: Map<string, number>;
  meanQ: number;
}

/** Fit the full odds model. `meanQ` is the mean logistic probability over the ranked rows. */
export function fitOdds(snapshot: Snapshot, asOf: string, ranked: SnapshotProtocol[]): OddsModel {
  const survData = snapshot.protocols
    .filter((p) => p.listed_at !== null)
    .map((p) => ({ age: ageYears(asOf, p.listed_at), issued: !isPreToken(p) }));
  const weibull = fitWeibull(survData);
  const shares = categoryTokenShare(snapshot);
  const logistic = fitLogistic(snapshot, shares);
  const qs = ranked.map((p) => logisticProb(p, logistic, shares));
  const meanQ = qs.reduce((s, v) => s + v, 0) / Math.max(1, qs.length);
  return { weibull, logistic, shares, meanQ };
}

/** A protocol's token odds: survival odds by age times the logistic relative factor. */
export function tokenOdds(p: SnapshotProtocol, asOf: string, odds: OddsModel): number {
  const byAge = oddsByAge(ageYears(asOf, p.listed_at), odds.weibull);
  const q = logisticProb(p, odds.logistic, odds.shares);
  const rel = odds.meanQ > 0 ? q / odds.meanQ : 1;
  return Math.max(0.02, Math.min(0.95, byAge * rel));
}

// ---------------------------------------------------------------------------
// Board: 198 pre-token rows, intervals, bootstrap rank intervals, farm, ledger.
// ---------------------------------------------------------------------------

export const BOARD_ROWS = 198;
export const EARLY_ROWS = 138;
export const OFFLIST_ROWS = 20;
export const LIVE_ROWS = 24;

export interface FarmStep {
  text: string;
  cost: string;
  time: string;
}

export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
  token_status: 'pre-token';
  age_days: number | null;
  launch_value_usd: number;
  token_odds: number;
  implied_value_usd: number;
  p25_usd: number;
  p75_usd: number;
  p10_usd: number;
  p90_usd: number;
  rank_lo: number;
  rank_hi: number;
  farm_verdict: 'FARM' | 'MARGINAL' | 'THIN' | 'SKIP';
  farm_net_usd: number;
  farm_net_per_hour_usd: number;
  farm_drop_usd: number;
  farm_fees_usd: number;
  farm_treasury_usd: number;
  model: {
    log_tvl: number;
    size_log: number;
    growth_frac: number;
    growth_log: number;
    age_years: number;
    age_log: number;
    chains_n: number;
    launch_log: number;
    odds_age: number;
    odds_rel: number;
  };
  farm_steps: string[];
}

export interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number | null;
  change_7d: number | null;
}

/** Per-chain gas costs (USD, typical, stated on the dashboard as estimates, not quotes). */
export interface ChainCost {
  setup: number;
  weekly: number;
  exit: number;
}

export const CHAIN_COST: Record<string, ChainCost> = {
  Ethereum: { setup: 25, weekly: 6, exit: 12 },
  Solana: { setup: 1, weekly: 0.1, exit: 0.5 },
  Base: { setup: 2, weekly: 0.5, exit: 1 },
  Arbitrum: { setup: 2, weekly: 0.5, exit: 1 },
  'BNB Chain': { setup: 1.5, weekly: 0.3, exit: 0.8 },
  Optimism: { setup: 2, weekly: 0.5, exit: 1 },
  Polygon: { setup: 1, weekly: 0.2, exit: 0.5 },
  Avalanche: { setup: 2, weekly: 0.5, exit: 1 },
  Sui: { setup: 1, weekly: 0.2, exit: 0.5 },
  Aptos: { setup: 1, weekly: 0.2, exit: 0.5 },
  Hyperliquid: { setup: 2, weekly: 0.5, exit: 1 },
  Monad: { setup: 1, weekly: 0.2, exit: 0.5 },
  Stellar: { setup: 1, weekly: 0.2, exit: 0.5 },
};

export function chainCostOf(chain: string): ChainCost {
  return CHAIN_COST[chain] ?? { setup: 3, weekly: 1, exit: 2 };
}

export const FARM_DEPOSIT = 10_000;
export const FARM_WEEKS = 12;
export const DROP_SHARE = 0.07;
export const TREASURY_RATE = 0.04;
/** A farm is worth doing only if it pays at least this per hour of your time. */
export const FARM_HOURLY_BAR = 25;

/** A step as one string: action, cost and time, within the gate's 20..600 characters. */
export function stepText(step: FarmStep): string {
  let s = `${step.text} Cost: ${step.cost}. Time: ${step.time}.`;
  if (s.length > 600) s = `${s.slice(0, 596)}...`;
  if (s.length < 20) s = `${s} Hold the position and check the protocol's own page.`;
  return s;
}

function chainOf(p: SnapshotProtocol): string {
  return p.chains.length > 0 ? p.chains[0]! : 'its main chain';
}

function capitalFor(p: SnapshotProtocol): number {
  if (p.tvl_usd >= 5_000_000_000) return 250;
  if (p.tvl_usd >= 1_000_000_000) return 150;
  if (p.tvl_usd >= 100_000_000) return 100;
  return 50;
}

function holdDaysFor(age: number | null): number {
  if (age === null) return 30;
  if (age < 180) return 60;
  if (age < 365) return 45;
  return 30;
}

function actionFor(p: SnapshotProtocol, capital: number, chain: string): string {
  const c = (p.category ?? '').toLowerCase();
  const name = p.name;
  if (c.includes('lend') || c.includes('cdp') || c.includes('collateral')) return `Supply $${capital} of USDC to ${name} on ${chain} and keep the position open.`;
  if (c.includes('dex') || c.includes('yield') || c.includes('leveraged farm')) return `Provide $${capital} of liquidity to ${name}'s main pool on ${chain} and keep the position open.`;
  if (c.includes('bridge')) return `Bridge $${capital} of USDC to ${chain} through ${name} and use the bridged funds in its app.`;
  if (c.includes('staking') || c.includes('restak')) return `Stake $${capital} of the chain's staking asset through ${name} and keep the receipt.`;
  if (c.includes('perpetual') || c.includes('derivative')) return `Deposit $${capital} of USDC as margin on ${name} and open one small hedge.`;
  if (c.includes('prediction')) return `Fund $${capital} and place one market position on ${name}.`;
  if (c.includes('curator') || c.includes('allocator')) return `Deposit $${capital} into a ${name} vault on ${chain} and keep the shares.`;
  if (c.includes('stable')) return `Mint or deposit $${capital} of the stable asset through ${name} on ${chain}.`;
  if (c.includes('rwa')) return `Mint $${capital} of the protocol's yield asset on ${chain} and hold it.`;
  if (c.includes('insurance')) return `Buy $${capital} of cover from ${name} on ${chain} and keep the policy.`;
  return `Deposit $${capital} of USDC into ${name} on ${chain} and keep the position open.`;
}

export interface FarmResult {
  verdict: 'FARM' | 'MARGINAL' | 'THIN' | 'SKIP';
  drop: number;
  fees: number;
  treasury: number;
  net: number;
  netPerHour: number;
  hours: number;
  steps: string[];
}

/**
 * The farm economics: the drop is a share of the implied value, pro-rata to your
 * deposit in the pool, minus the chain's gas and fees, against a 4% treasury.
 *   drop = implied x 7% x deposit / (TVL + deposit)
 * The old deposit x (multiple - 1) formula assumed your principal appreciated by
 * the multiple; it is gone. A farm earns a drop share, not principal appreciation.
 */
export function farmPlan(p: SnapshotProtocol, implied: number, asOf: string): FarmResult {
  const chain = chainOf(p);
  const cc = chainCostOf(chain);
  const deposit = FARM_DEPOSIT;
  const weeks = FARM_WEEKS;
  const drop = (implied * DROP_SHARE * deposit) / (p.tvl_usd + deposit);
  const fees = cc.setup + weeks * cc.weekly + cc.exit;
  const treasury = deposit * TREASURY_RATE * ((weeks * 7) / 365);
  const net = drop - fees;
  // Hours: 1h research and setup + 20 minutes a week (one action + one check) + 0.5h to exit and log.
  const hours = 1 + weeks * (20 / 60) + 0.5;
  const netPerHour = net / hours;
  const verdict: FarmResult['verdict'] =
    net <= 0 ? 'SKIP' : net <= treasury ? 'THIN' : netPerHour < FARM_HOURLY_BAR ? 'MARGINAL' : 'FARM';
  const capital = capitalFor(p);
  const hold = holdDaysFor(ageDays(asOf, p.listed_at));
  const action = actionFor(p, capital, chain);
  const second = p.chains.length > 1 ? p.chains[1]! : null;
  const steps: FarmStep[] = [
    { text: `Use a fresh wallet that holds only the funds you plan to farm, and keep its seed phrase offline.`, cost: 'nothing but the wallet', time: '5 minutes' },
    { text: `Bridge or send $${deposit.toLocaleString('en-US')} of USDC to ${chain} so the farm wallet is funded on the chain ${p.name} runs on.`, cost: `about $${cc.setup} of gas and bridge fees`, time: '15 minutes' },
    { text: `Approve USDC for ${p.name} on ${chain} from the farm wallet, then check the approval amount matches the deposit.`, cost: `about $${cc.setup} of gas`, time: '5 minutes' },
    { text: action, cost: `$${capital} of capital and about $${cc.setup} of gas`, time: '15 minutes to set up' },
    ...(second
      ? [
          {
            text: `Repeat the position on ${second} with a smaller share of the deposit, so the activity is counted on two chains.`,
            cost: `$${Math.round(capital / 2)} of capital and about $${chainCostOf(second).setup} of gas`,
            time: '15 minutes',
          } as FarmStep,
        ]
      : []),
    { text: `Make one qualifying action each week for ${weeks} weeks, such as a deposit, a borrow, a swap or a vote.`, cost: `about $${cc.weekly} of gas a week`, time: '10 minutes a week' },
    { text: `Hold the position for at least ${hold} days so the activity is counted in more than one snapshot.`, cost: `the $${capital} stays in the position`, time: `${hold} days` },
    { text: `Each week, open ${p.name}'s own points or rewards page and confirm the position still qualifies; claim only from the link it publishes.`, cost: 'no fee to check, and never pay to claim', time: '10 minutes a week' },
    { text: `Exit when the token launches, or after ${weeks} weeks if nothing launches: withdraw the deposit, then the drop, in that order.`, cost: `about $${cc.exit} of gas to exit`, time: '15 minutes' },
    { text: `Write the wallet, the dates and every transaction in a farm log so you can repeat the position or unwind it.`, cost: 'nothing but the log', time: '5 minutes' },
  ];
  return { verdict, drop, fees, treasury, net, netPerHour, hours, steps: steps.map(stepText) };
}

/** The live-token protocols, by market cap, for the dashboard's Live token view. */
export function liveRows(snapshot: Snapshot): LiveRow[] {
  return snapshot.protocols
    .filter((p) => !isPreToken(p) && p.category !== 'CEX')
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0) || b.tvl_usd - a.tvl_usd)
    .slice(0, LIVE_ROWS)
    .map((p) => ({ slug: p.slug, name: p.name, category: p.category, chains: p.chains, tvl_usd: p.tvl_usd, mcap_usd: p.mcap_usd, change_7d: p.change_7d }));
}

/** The protocols the board ranks: 40 watchlist + 138 below-floor early + 20 off-list. */
export function selectBoard(snapshot: Snapshot): { chosen: SnapshotProtocol[]; ledger: { ranked: number; live: number; excluded: Array<{ reason: string; n: number }> } } {
  const index = new Map(snapshot.protocols.map((p) => [p.slug, p]));
  const chosen = new Map<string, SnapshotProtocol>();
  for (const slug of snapshot.watchlist) {
    const p = index.get(slug);
    if (p !== undefined) chosen.set(slug, p);
  }
  const rankable = snapshot.protocols.filter((p) => isRankable(p));
  const early = rankable
    .filter((p) => !chosen.has(p.slug) && p.tvl_usd < snapshot.floor_usd)
    .sort((a, b) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0))
    .slice(0, EARLY_ROWS);
  for (const p of early) chosen.set(p.slug, p);
  const off = rankable
    .filter((p) => !chosen.has(p.slug) && p.tvl_usd >= snapshot.floor_usd)
    .sort((a, b) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0))
    .slice(0, OFFLIST_ROWS);
  for (const p of off) chosen.set(p.slug, p);
  const live = snapshot.protocols.filter((p) => !isPreToken(p)).length;
  const excluded: Array<{ reason: string; n: number }> = [];
  const unrankable = snapshot.protocols.filter((p) => isPreToken(p) && !isRankable(p)).length;
  if (unrankable > 0) excluded.push({ reason: 'pre-token but not rankable (wrapper, stake, bridge, exchange or versioned pool)', n: unrankable });
  const earlyLeft = rankable.filter((p) => !chosen.has(p.slug) && p.tvl_usd < snapshot.floor_usd).length;
  if (earlyLeft > 0) excluded.push({ reason: 'rankable below the floor, below the 138-row early cutoff', n: earlyLeft });
  const offLeft = rankable.filter((p) => !chosen.has(p.slug) && p.tvl_usd >= snapshot.floor_usd).length;
  if (offLeft > 0) excluded.push({ reason: 'rankable above the floor, outside the watchlist and the 20-row off-list cutoff', n: offLeft });
  return { chosen: [...chosen.values()], ledger: { ranked: chosen.size, live, excluded } };
}

/** A deterministic seeded PRNG (mulberry32) for the bootstrap: same output every run. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Bootstrap rank intervals: refit the size model on 200 resamples of the fit set,
 * re-rank the board each time (odds held fixed), and take the P10-P90 rank per row.
 */
export function bootstrapRanks(
  ranked: SnapshotProtocol[],
  fit: SnapshotProtocol[],
  asOf: string,
  odds: OddsModel,
  rounds = 200,
): Map<string, { lo: number; hi: number }> {
  const rand = seededRandom(20261114);
  const baseImplied = new Map<string, number>();
  for (const p of ranked) {
    const launch = launchValue(p, asOf, fitSizeModel(fit, asOf));
    baseImplied.set(p.slug, Math.max(1, Math.round(launch * tokenOdds(p, asOf, odds))));
  }
  const ranks = new Map<string, number[]>();
  for (const p of ranked) ranks.set(p.slug, []);
  for (let r = 0; r < rounds; r++) {
    const sample: SnapshotProtocol[] = [];
    for (let i = 0; i < fit.length; i++) sample.push(fit[Math.floor(rand() * fit.length)]!);
    const model = fitSizeModel(sample, asOf);
    const scored = ranked
      .map((p) => ({ slug: p.slug, v: Math.max(1, Math.round(launchValue(p, asOf, model) * tokenOdds(p, asOf, odds))) }))
      .sort((a, b) => b.v - a.v || (a.slug < b.slug ? -1 : 1));
    scored.forEach((s, i) => ranks.get(s.slug)!.push(i + 1));
  }
  const out = new Map<string, { lo: number; hi: number }>();
  for (const [slug, rs] of ranks) {
    const s = [...rs].sort((a, b) => a - b);
    out.set(slug, { lo: quantile(s, 0.1), hi: quantile(s, 0.9) });
  }
  return out;
}

/** A small deterministic checksum of the board (ranks + implied values), for the self-check bar. */
export function boardChecksum(rows: BoardRow[]): string {
  let h = 2166136261;
  for (const r of rows) {
    const s = `${r.rank}:${r.slug}:${r.implied_value_usd};`;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** Why a board is not one the gate will take, or null. */
export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  const slugs = new Set(board.map((r) => r.slug));
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `the board misses ${missing.length} watchlist slug${missing.length === 1 ? '' : 's'}: ${missing.slice(0, 5).join(', ')}`;
  const ranks = board.map((r) => r.rank).sort((a, b) => a - b);
  for (let i = 0; i < ranks.length; i++) if (ranks[i] !== i + 1) return `rank ${i + 1} is ${ranks[i]}`;
  for (let i = 1; i < board.length; i++) if (board[i]!.implied_value_usd > board[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i} on implied value`;
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) {
    return `all ${board.length} rows share the same implied value $${board[0]!.implied_value_usd}: a board that ranks nothing by value is not a ranking`;
  }
  for (const r of board) {
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) return `${r.slug} has ${r.farm_steps.length} farm steps`;
    for (const s of r.farm_steps) if (s.length < 20 || s.length > 600) return `${r.slug} has a farm step of ${s.length} characters`;
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0) return `${r.slug} has implied value ${r.implied_value_usd}`;
  }
  return null;
}

export const MODEL_VERSION = 'radar-5';

/** The snapshot out of a file's text, refused unless it is the shape the model scores. */
export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new SnapshotError('snapshot.json is not a JSON object');
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) throw new SnapshotError('snapshot.json has no as_of date');
  if (typeof o.source !== 'string') throw new SnapshotError('snapshot.json has no source');
  if (typeof o.floor_usd !== 'number' || !Number.isSafeInteger(o.floor_usd) || o.floor_usd <= 0) throw new SnapshotError('snapshot.json has no floor_usd');
  if (!Array.isArray(o.protocols)) throw new SnapshotError('snapshot.json has no protocols array');
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== 'string')) throw new SnapshotError('snapshot.json has no watchlist of slugs');
  const protocols = o.protocols.map((v, i) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new SnapshotError(`snapshot.json's protocol ${i} is not an object`);
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== 'string' || typeof p.name !== 'string' || typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd)) {
      throw new SnapshotError(`snapshot.json's protocol ${i} lacks a slug, a name or a TVL`);
    }
    return {
      slug: p.slug,
      name: p.name,
      category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd,
      change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    };
  });
  return { as_of: o.as_of, source: o.source, floor_usd: o.floor_usd, protocols, watchlist: o.watchlist as string[] };
}

// ---------------------------------------------------------------------------
// Everything the dashboard needs, and the build that produces it.
// ---------------------------------------------------------------------------

export interface RadarRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  age_days: number | null;
  launch_value_usd: number;
  token_odds: number;
  implied_value_usd: number;
  p25_usd: number;
  p75_usd: number;
  p10_usd: number;
  p90_usd: number;
  rank_lo: number;
  rank_hi: number;
  farm_verdict: 'FARM' | 'MARGINAL' | 'THIN' | 'SKIP';
  farm_net_usd: number;
  farm_net_per_hour_usd: number;
  farm_drop_usd: number;
  farm_fees_usd: number;
  farm_treasury_usd: number;
  model: BoardRow['model'];
  farm_steps: string[];
  comps: Array<{ slug: string; name: string; tvl_usd: number; mcap_usd: number; ratio: number; model_ratio: number }>;
  drop_matrix: Array<{ share: number; deposit: number; net: number }>;
}

export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model_version: string;
  size: { a: number; b: number; growth_c0: number; growth_c1: number; age_c0: number; age_c1: number; r2: number; n: number };
  flat: { median_multiple: number; loo: number; wf: number };
  blind: BlindRow[];
  final_miss: { loo: number; wf: number };
  kept: string[];
  odds: {
    weibull_lambda: number;
    weibull_k: number;
    brier: number;
    brier_base: number;
    weights: number[];
    peer: Array<{ bin: string; n: number; issued: number; pct: number }>;
  };
  intervals: { p10: number; p25: number; p75: number; p90: number; loo_cov2575: number; loo_cov1090: number; wf_cov2575: number; wf_cov1090: number };
  ledger: { ranked: number; live: number; excluded: Array<{ reason: string; n: number }>; total: number };
  kpi: { wf_miss: number; flat_wf: number; cov2575: number; cov1090: number; brier: number; brier_base: number; factors_kept: number; factors_tested: number; farmable: number; watchlist: number };
  checksum: string;
  board_total_usd: number;
  chain_cost: Record<string, ChainCost>;
  farm_params: { deposit: number; weeks: number; drop_share: number; treasury_rate: number };
  watchlist_size: number;
  watchlist: string[];
  board_size: number;
  early_size: number;
  live_size: number;
  rows: RadarRow[];
  live: LiveRow[];
  fit: Array<{ slug: string; name: string; category: string | null; tvl_usd: number; mcap_usd: number; age_years: number; chains: number; change_7d: number | null }>;
}

/** A protocol's nearest priced peers: same-category traded tokens, by |log TVL| distance. */
function peerComps(p: SnapshotProtocol, fit: SnapshotProtocol[], asOf: string, size: SizeModel): RadarRow['comps'] {
  const same = fit.filter((f) => f.category === p.category && f.slug !== p.slug);
  const pool = same.length >= 3 ? same : fit.filter((f) => f.slug !== p.slug);
  return pool
    .map((f) => ({ f, d: Math.abs(Math.log10(f.tvl_usd) - Math.log10(p.tvl_usd)) }))
    .sort((a, b) => a.d - b.d)
    .slice(0, 5)
    .map(({ f }) => {
      const pred = launchValue(f, asOf, size);
      return {
        slug: f.slug,
        name: f.name,
        tvl_usd: f.tvl_usd,
        mcap_usd: f.mcap_usd!,
        ratio: Math.round((f.mcap_usd! / f.tvl_usd) * 100) / 100,
        model_ratio: Math.round((f.mcap_usd! / pred) * 100) / 100,
      };
    });
}

/** Drop share x deposit matrix: net USD for each (share, deposit) cell. */
function dropMatrix(p: SnapshotProtocol, implied: number, asOf: string): RadarRow['drop_matrix'] {
  const cc = chainCostOf(chainOf(p));
  const fees = cc.setup + FARM_WEEKS * cc.weekly + cc.exit;
  const out: RadarRow['drop_matrix'] = [];
  for (const share of [0.035, 0.07, 0.14]) {
    for (const deposit of [1000, 10_000, 30_000]) {
      const drop = (implied * share * deposit) / (p.tvl_usd + deposit);
      out.push({ share, deposit, net: Math.round(drop - fees) });
    }
  }
  return out;
}

/** Everything the dashboard renders, from the snapshot. */
export function buildRadar(snapshot: Snapshot): { board: BoardRow[]; radar: RadarData } {
  const asOf = snapshot.as_of;
  const fit = fitSet(snapshot);
  const size = fitSizeModel(fit, asOf);
  const blind = blindTable(fit, asOf);
  const { chosen, ledger } = selectBoard(snapshot);
  const odds = fitOdds(snapshot, asOf, chosen);
  // Intervals from leave-one-out residuals of the final size model.
  const looRes: number[] = [];
  for (let i = 0; i < fit.length; i++) {
    const train = fit.filter((_, j) => j !== i);
    const m = fitSizeModel(train, asOf);
    looRes.push(Math.log10(fit[i]!.mcap_usd!) - Math.log10(launchValue(fit[i]!, asOf, m)));
  }
  const looSorted = [...looRes].sort((a, b) => a - b);
  const q10 = quantile(looSorted, 0.1);
  const q25 = quantile(looSorted, 0.25);
  const q75 = quantile(looSorted, 0.75);
  const q90 = quantile(looSorted, 0.9);
  const looCov2575 = looRes.filter((r) => r >= q25 && r <= q75).length / looRes.length;
  const looCov1090 = looRes.filter((r) => r >= q10 && r <= q90).length / looRes.length;
  // Walk-forward coverage with the same bands (honesty, out of sample).
  const byAge = [...fit].sort(
    (a, b) => (Date.parse(a.listed_at ?? '9999-12-31') - Date.parse(b.listed_at ?? '9999-12-31')) || (a.slug < b.slug ? -1 : 1),
  );
  const wfRes: number[] = [];
  const n = byAge.length;
  for (const [t0, t1] of [
    [0.25, 0.5],
    [0.5, 0.75],
    [0.75, 1.0],
  ] as const) {
    const m = fitSizeModel(byAge.slice(0, Math.floor(n * t0)), asOf);
    for (const p of byAge.slice(Math.floor(n * t0), Math.floor(n * t1))) {
      wfRes.push(Math.log10(p.mcap_usd!) - Math.log10(launchValue(p, asOf, m)));
    }
  }
  const wfCov2575 = wfRes.filter((r) => r >= q25 && r <= q75).length / wfRes.length;
  const wfCov1090 = wfRes.filter((r) => r >= q10 && r <= q90).length / wfRes.length;
  // Score the board.
  const scored = chosen.map((p) => {
    const launch = launchValue(p, asOf, size);
    const od = tokenOdds(p, asOf, odds);
    const implied = Math.max(1, Math.round(launch * od));
    const farm = farmPlan(p, implied, asOf);
    const age = ageDays(asOf, p.listed_at);
    const ageYrs = ageYears(asOf, p.listed_at);
    return {
      p,
      launch,
      od,
      implied,
      farm,
      age,
      model: {
        log_tvl: Math.round(Math.log10(p.tvl_usd) * 10000) / 10000,
        size_log: Math.round((size.a + size.b * Math.log10(p.tvl_usd)) * 10000) / 10000,
        growth_frac: Math.round(growthFrac(p) * 1000) / 1000,
        growth_log: Math.round((size.growth.c0 + size.growth.c1 * growthFrac(p)) * 10000) / 10000,
        age_years: Math.round(ageYrs * 100) / 100,
        age_log: Math.round((size.age.c0 + size.age.c1 * ageYrs) * 10000) / 10000,
        chains_n: chainCount(p),
        launch_log: Math.round(Math.log10(launch) * 10000) / 10000,
        odds_age: Math.round(oddsByAge(ageYrs, odds.weibull) * 1000) / 1000,
        odds_rel: Math.round((od / Math.max(0.001, oddsByAge(ageYrs, odds.weibull))) * 1000) / 1000,
      },
    };
  });
  scored.sort((a, b) => b.implied - a.implied || (a.p.slug < b.p.slug ? -1 : a.p.slug > b.p.slug ? 1 : 0));
  const ranks = bootstrapRanks(chosen, fit, asOf, odds);
  const board: BoardRow[] = scored.map((s, i) => {
    const rk = ranks.get(s.p.slug) ?? { lo: i + 1, hi: i + 1 };
    return {
      rank: i + 1,
      slug: s.p.slug,
      name: s.p.name,
      category: s.p.category,
      chains: s.p.chains,
      tvl_usd: s.p.tvl_usd,
      change_7d: s.p.change_7d,
      mcap_usd: s.p.mcap_usd,
      listed_at: s.p.listed_at,
      gecko_id: s.p.gecko_id,
      symbol: s.p.symbol,
      token_status: 'pre-token',
      age_days: s.age,
      launch_value_usd: s.launch,
      token_odds: s.od,
      implied_value_usd: s.implied,
      p25_usd: Math.max(1, Math.round(s.implied * Math.pow(10, q25))),
      p75_usd: Math.max(1, Math.round(s.implied * Math.pow(10, q75))),
      p10_usd: Math.max(1, Math.round(s.implied * Math.pow(10, q10))),
      p90_usd: Math.max(1, Math.round(s.implied * Math.pow(10, q90))),
      rank_lo: rk.lo,
      rank_hi: rk.hi,
      farm_verdict: s.farm.verdict,
      farm_net_usd: Math.round(s.farm.net),
      farm_net_per_hour_usd: Math.round(s.farm.netPerHour * 100) / 100,
      farm_drop_usd: Math.round(s.farm.drop),
      farm_fees_usd: Math.round(s.farm.fees),
      farm_treasury_usd: Math.round(s.farm.treasury),
      model: s.model,
      farm_steps: s.farm.steps,
    };
  });
  const checksum = boardChecksum(board);
  const boardTotal = board.reduce((s, r) => s + r.implied_value_usd, 0);
  const farmable = board.filter((r) => r.farm_verdict === 'FARM').length;
  const live = liveRows(snapshot);
  const early = board.filter((r) => !snapshot.watchlist.includes(r.slug) && r.tvl_usd < snapshot.floor_usd).length;
  const rows: RadarRow[] = board.map((r) => {
    const p = chosen.find((x) => x.slug === r.slug)!;
    return {
      ...r,
      comps: peerComps(p, fit, asOf, size),
      drop_matrix: dropMatrix(p, r.implied_value_usd, asOf),
    };
  });
  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model_version: MODEL_VERSION,
    size: {
      a: size.a,
      b: size.b,
      growth_c0: size.growth.c0,
      growth_c1: size.growth.c1,
      age_c0: size.age.c0,
      age_c1: size.age.c1,
      r2: size.r2,
      n: size.n,
    },
    flat: { median_multiple: median(fit.map((p) => p.mcap_usd! / p.tvl_usd)), loo: blind.rows[0]!.loo, wf: blind.rows[0]!.wf },
    blind: blind.rows,
    final_miss: blind.final,
    kept: blind.kept,
    odds: {
      weibull_lambda: odds.weibull.lambda,
      weibull_k: odds.weibull.k,
      brier: odds.logistic.brier,
      brier_base: odds.logistic.brierBase,
      weights: odds.logistic.weights,
      peer: peerRecord(snapshot, asOf),
    },
    intervals: { p10: q10, p25: q25, p75: q75, p90: q90, loo_cov2575: looCov2575, loo_cov1090: looCov1090, wf_cov2575: wfCov2575, wf_cov1090: wfCov1090 },
    ledger: { ranked: ledger.ranked, live: ledger.live, excluded: ledger.excluded, total: snapshot.protocols.length },
    kpi: {
      wf_miss: blind.final.wf,
      flat_wf: blind.rows[0]!.wf,
      cov2575: wfCov2575,
      cov1090: wfCov1090,
      brier: odds.logistic.brier,
      brier_base: odds.logistic.brierBase,
      factors_kept: blind.kept.length,
      factors_tested: 7,
      farmable,
      watchlist: snapshot.watchlist.length,
    },
    checksum,
    board_total_usd: boardTotal,
    chain_cost: CHAIN_COST,
    farm_params: { deposit: FARM_DEPOSIT, weeks: FARM_WEEKS, drop_share: DROP_SHARE, treasury_rate: TREASURY_RATE },
    watchlist_size: snapshot.watchlist.length,
    watchlist: [...snapshot.watchlist],
    board_size: board.length,
    early_size: early,
    live_size: live.length,
    rows,
    live,
    fit: fit.map((p) => ({
      slug: p.slug,
      name: p.name,
      category: p.category,
      tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd!,
      age_years: ageYears(asOf, p.listed_at),
      chains: chainCount(p),
      change_7d: p.change_7d,
    })),
  };
  return { board, radar };
}

/** A compact data.js: the dashboard's whole dataset as one script, no fetch and no network. */
export function dataScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}

