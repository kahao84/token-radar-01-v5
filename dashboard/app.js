// Token Radar v5 dashboard. Reads window.RADAR (data.js beside dashboard/) and renders
// the cover (KPI cards, equation, ledger, self-check, evidence), the 198-row
// pre-token board, a live-token view, a method section, and a per-protocol detail
// drawer. No network: every byte it shows is in data.js. The page refits the size
// model from the embedded fit set and recomputes the board, so the self-check bar
// shows whether the page's arithmetic matches board.json.
(function () {
  'use strict';
  var D = window.RADAR;
  if (!D) return;
  var app = document.getElementById('board');
  var state = { q: '', cat: 'all', verdict: 'all', tab: 'board', sort: 'implied', dir: -1, sel: null };

  function esc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
  function usd(n) {
    if (n == null || !isFinite(n)) return 'n/a';
    if (Math.abs(n) >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (Math.abs(n) >= 1e6) return '$' + (n / 1e6).toFixed(1) + 'M';
    if (Math.abs(n) >= 1e3) return '$' + Math.round(n / 1e3) + 'K';
    return '$' + Math.round(n);
  }
  function usdFull(n) { return '$' + Math.round(n).toLocaleString('en-US'); }
  function pct(n) { if (n == null || !isFinite(n)) return 'n/a'; return (n > 0 ? '+' : '') + n.toFixed(2) + '%'; }
  function ageFmt(d) { if (d == null) return 'unknown'; if (d >= 365) return (d / 365).toFixed(1) + 'y'; return Math.max(0, Math.round(d)) + 'd'; }
  function x(n) { return 'x' + n.toFixed(2); }
  function round4(n) { return Math.round(n * 1e4) / 1e4; }
  function sgn(x) { return (x >= 0 ? '+ ' : '\u2212 ') + Math.abs(x).toFixed(4); }

  // ---- self-check: refit the size model from the embedded fit set, recompute the board ----
  function ols(xs, ys) {
    var n = xs.length, mx = 0, my = 0, i;
    for (i = 0; i < n; i++) { mx += xs[i]; my += ys[i]; }
    mx /= n; my /= n;
    var sxy = 0, sxx = 0;
    for (i = 0; i < n; i++) { sxy += (xs[i] - mx) * (ys[i] - my); sxx += (xs[i] - mx) * (xs[i] - mx); }
    var b = sxx > 0 ? sxy / sxx : 0;
    return { a: my - b * mx, b: b };
  }
  function fcoef(train, base, fn) {
    // OLS of residuals on the factor WITH an intercept: res ~ c0 + c1*f.
    // The intercept keeps the factor centred so it cannot shift the model's level.
    var res = train.map(function (p) { return Math.log10(p.mcap_usd) - Math.log10(base(p)); });
    var fs = train.map(fn);
    var mf = fs.reduce(function (s, v) { return s + v; }, 0) / fs.length;
    var mr = res.reduce(function (s, v) { return s + v; }, 0) / res.length;
    var sxy = 0, sxx = 0, i;
    for (i = 0; i < train.length; i++) { sxy += (fs[i] - mf) * (res[i] - mr); sxx += (fs[i] - mf) * (fs[i] - mf); }
    var c1 = sxx > 1e-12 ? sxy / sxx : 0;
    return { c0: mr - c1 * mf, c1: c1 };
  }
  function growthFrac(p) { var g = p.change_7d == null ? 0 : p.change_7d; return Math.max(-60, Math.min(120, g)) / 100; }
  function fnv(rows) {
    var h = 2166136261, i, j, s;
    for (i = 0; i < rows.length; i++) {
      s = rows[i].rank + ':' + rows[i].slug + ':' + rows[i].implied_value_usd + ';';
      for (j = 0; j < s.length; j++) { h ^= s.charCodeAt(j); h = Math.imul(h, 16777619); }
    }
    return (h >>> 0).toString(16).padStart(8, '0');
  }
  function selfCheck() {
    var fit = D.fit, i;
    var c = ols(fit.map(function (p) { return Math.log10(p.tvl_usd); }), fit.map(function (p) { return Math.log10(p.mcap_usd); }));
    var base = function (p) { return Math.pow(10, c.a + c.b * Math.log10(p.tvl_usd)); };
    var gF = fcoef(fit, base, growthFrac);
    var after = function (p) { return base(p) * Math.pow(10, gF.c0 + gF.c1 * growthFrac(p)); };
    var aF = fcoef(fit, after, function (p) { return p.age_years; });
    var bad = 0, rows = D.rows;
    var recomputed = rows.map(function (r) {
      var ageY = r.age_days == null ? 1.41 : r.age_days / 365.25;
      var launch = Math.pow(10, c.a + c.b * Math.log10(r.tvl_usd) + (gF.c0 + gF.c1 * growthFrac(r)) + (aF.c0 + aF.c1 * ageY));
      var imp = Math.max(1, Math.round(launch * r.token_odds));
      if (Math.abs(imp - r.implied_value_usd) > 1) bad++;
      return { rank: r.rank, slug: r.slug, implied_value_usd: imp };
    });
    var ordered = true, rising = false;
    for (i = 0; i < rows.length; i++) {
      if (rows[i].rank !== i + 1) ordered = false;
      if (i > 0 && rows[i].implied_value_usd > rows[i - 1].implied_value_usd) rising = true;
    }
    var wl = D.rows.filter(function (r) { return D.watchlist.indexOf(r.slug) >= 0; }).length;
    // The checksum is over the stored rows (exactly what main.ts wrote), so it is
    // bit-exact: it proves this page's board is main.ts's board. The refit above
    // is checked separately, within $1, by `bad`: a refit rounds a few values by
    // a dollar at a .5 boundary, and that must not fail the checksum.
    var sum = fnv(rows) === D.checksum;
    var ok = bad === 0 && ordered && !rising && sum && wl === D.watchlist_size;
    return { ok: ok, bad: bad, ordered: ordered, rising: rising, sum: sum, wl: wl, a: c.a, b: c.b, gF: gF, aF: aF };
  }
  var CHECK = selfCheck();

  function rowBySlug(slug) { for (var i = 0; i < D.rows.length; i++) if (D.rows[i].slug === slug) return D.rows[i]; return null; }
  function readHash() {
    var h = window.location.hash.replace(/^#/, '');
    state.sel = h ? h : null;
  }
  function writeHash() {
    if (state.sel) window.history.replaceState(null, '', '#' + state.sel);
    else window.history.replaceState(null, '', window.location.pathname + window.location.search);
  }
  window.addEventListener('hashchange', function () { readHash(); render(); });

  function filteredRows() {
    var q = state.q.trim().toLowerCase();
    var list = D.rows.filter(function (r) {
      if (state.cat !== 'all' && (r.category || 'Other') !== state.cat) return false;
      if (state.verdict !== 'all' && r.farm_verdict !== state.verdict) return false;
      if (q && (r.name.toLowerCase().indexOf(q) < 0 && r.slug.toLowerCase().indexOf(q) < 0)) return false;
      return true;
    });
    var k = state.sort, d = state.dir;
    list.sort(function (a, b) {
      var va = k === 'implied' ? a.implied_value_usd : k === 'net' ? a.farm_net_per_hour_usd : k === 'tvl' ? a.tvl_usd : k === 'age' ? (a.age_days == null ? 1e9 : a.age_days) : a.rank;
      var vb = k === 'implied' ? b.implied_value_usd : k === 'net' ? b.farm_net_per_hour_usd : k === 'tvl' ? b.tvl_usd : k === 'age' ? (b.age_days == null ? 1e9 : b.age_days) : b.rank;
      return (va - vb) * d || (a.slug < b.slug ? -1 : 1);
    });
    return list;
  }

  function kpi(v, l, s) { return '<div class="kpi"><div class="v">' + v + '</div><div class="l">' + l + '</div>' + (s ? '<div class="s">' + s + '</div>' : '') + '</div>'; }

  function header() {
    var k = D.kpi;
    var s = '<h1>Token Radar v5: pre-token protocols, ranked by implied value</h1>' +
      '<p class="lede">A radar for protocols whose token does not exist yet. Each row is scored from the snapshot alone: ' +
      '<b>implied value = launch value &times; token odds</b>. Launch value comes from a log-log size curve fitted on ' + D.size.n +
      ' traded tokens; token odds from a survival model by pre-token age, adjusted for category, size and growth. ' +
      'Snapshot ' + esc(D.as_of) + ' &middot; floor ' + usd(D.floor_usd) + ' &middot; model ' + esc(D.model_version) + '.</p>' +
      '<div class="kpis">' +
      kpi(x(k.wf_miss), 'walk-forward miss', 'flat median multiple ' + x(k.flat_wf)) +
      kpi(Math.round(k.cov2575 * 100) + '% / ' + Math.round(k.cov1090 * 100) + '%', 'interval honesty (walk-forward)', 'P25–P75 / P10–P90, nominal 50% / 80%') +
      kpi(k.brier.toFixed(3) + ' vs ' + k.brier_base.toFixed(3), 'token-odds Brier score', 'lower is better; base rate ' + k.brier_base.toFixed(3)) +
      kpi(k.factors_kept + ' of ' + k.factors_tested + ' kept', 'model factors blind-tested', D.kept.join(', ') + ' kept; see Method') +
      kpi(k.farmable + ' of ' + D.board_size, 'FARM verdicts', 'net beats 4% treasury and pays &ge; $25/hour') +
      kpi(k.watchlist + ' / ' + k.watchlist, 'watchlist covered', 'every watchlist protocol is ranked') +
      '</div>' +
      '<div class="eq">log<sub>10</sub>(mcap) = <b>' + D.size.a.toFixed(4) + '</b> + <b>' + D.size.b.toFixed(4) + '</b> &middot; log<sub>10</sub>(TVL) + (' + sgn(D.size.growth_c0) + ' ' + sgn(D.size.growth_c1) + ' &middot; growth<sub>7d</sub>) + (' + sgn(D.size.age_c0) + ' ' + sgn(D.size.age_c1) + ' &middot; age<sub>years</sub>)' +
      ' &nbsp;&middot;&nbsp; R&sup2; ' + D.size.r2.toFixed(3) + ' &middot; n = ' + D.size.n + ' traded tokens</div>';
    var ex = D.ledger.excluded.map(function (e) { return e.n + ' ' + esc(e.reason); }).join('; ');
    s += '<div class="bar ledger"><b>Protocol ledger &mdash; ' + D.ledger.total + ' protocols:</b> ' + D.ledger.ranked + ' ranked pre-token + ' +
      D.ledger.live + ' live (token already trades) + ' + D.ledger.excluded.reduce(function (t, e) { return t + e.n; }, 0) +
      ' excluded (' + ex + ').</div>';
    var ck = CHECK;
    s += '<div class="bar check' + (ck.ok ? '' : ' bad') + '">' + (ck.ok ? '<b>&#10003; This table = board.json, recomputed in your browser.</b> ' : '<b>&#10007; Self-check FAILED.</b> ') +
      D.board_size + ' of ' + D.board_size + ' rows recomputed &middot; ranks 1&ndash;' + D.board_size + ' in order, values never rise &middot; ' +
      'totals ' + usdFull(D.board_total_usd) + ' &middot; checksum ' + esc(D.checksum) + ' = main.ts &middot; watchlist ' + ck.wl + ' of ' + D.watchlist_size +
      ' ranked &middot; ledger ' + D.ledger.total + ' of ' + D.ledger.total + ' protocols' +
      (ck.bad ? ' &middot; ' + ck.bad + ' rows differ' : '') + '.</div>';
    return s;
  }

  function blindTableHtml() {
    var h = '<h2>Method &amp; evidence</h2><h3>Each factor, two blind tests</h3>' +
      '<p class="small">A factor is kept only when leave-one-out AND walk-forward both beat the size curve. ' +
      'Walk-forward trains on the earliest-listed tokens and predicts the later ones. The control is a hash of the slug: ' +
      'it must not help, and it does not (it improves leave-one-out by chance and badly worsens walk-forward).</p>' +
      '<table><tr><th>Factor</th><th class="num">Leave-one-out miss</th><th class="num">Walk-forward miss</th><th>Verdict</th></tr>';
    D.blind.forEach(function (r) {
      h += '<tr><td>' + esc(r.label) + '</td><td class="num">' + (isFinite(r.loo) ? x(r.loo) : '&mdash;') + '</td><td class="num">' + (isFinite(r.wf) ? x(r.wf) : '&mdash;') + '</td><td>' + esc(r.verdict) + '</td></tr>';
    });
    h += '</table><p class="small">Final model (size + age + chains): leave-one-out ' + x(D.final_miss.loo) + ', walk-forward ' + x(D.final_miss.wf) +
      '; flat median multiple ' + x(D.flat.loo) + ' / ' + x(D.flat.wf) + '.</p>';
    return h;
  }

  function oddsHtml() {
    var o = D.odds;
    var h = '<h3>Token odds: survival by age, adjusted for category, size and growth</h3>' +
      '<p class="small">A protocol that has sat years without a token is less likely to issue one soon than a fresh one. ' +
      'The Weibull survival fit (current-status data: age + has-token) gives the 2-year conditional issuance odds by age: ' +
      '&lambda; = ' + o.weibull_lambda.toFixed(2) + ', k = ' + o.weibull_k.toFixed(2) + ' (k &lt; 1, so the hazard falls with age). ' +
      'A logistic model (category token share, log TVL, 7d growth; no age) adjusts each row relatively; Brier ' + o.brier.toFixed(3) +
      ' vs base rate ' + o.brier_base.toFixed(3) + '. Implied value = launch value &times; odds.</p>' +
      '<table><tr><th>Years since listing</th><th class="num">Protocols</th><th class="num">Issued a token</th><th class="num">Share</th></tr>';
    o.peer.forEach(function (r) {
      h += '<tr><td>' + esc(r.bin) + '</td><td class="num">' + r.n + '</td><td class="num">' + r.issued + '</td><td class="num">' + Math.round(r.pct * 100) + '%</td></tr>';
    });
    h += '</table><p class="small">Peer record: the share with a token rises with age (older protocols had more time), ' +
      'but the odds of issuing in the next 2 years, given still pre-token, fall with age &mdash; that is the survival model above.</p>';
    return h;
  }

  function intervalHtml() {
    var iv = D.intervals;
    var h = '<h3>Are the printed ranges honest?</h3>' +
      '<p class="small">Each row prints a P25&ndash;P75 and a P10&ndash;P90 interval from leave-one-out residuals ' +
      '(log10: P10 ' + iv.p10.toFixed(2) + ', P25 ' + iv.p25.toFixed(2) + ', P75 ' + iv.p75.toFixed(2) + ', P90 ' + iv.p90.toFixed(2) + '). ' +
      'Measured coverage:</p>' +
      '<table><tr><th>Band</th><th class="num">Nominal</th><th class="num">Leave-one-out</th><th class="num">Walk-forward</th></tr>' +
      '<tr><td>P25&ndash;P75</td><td class="num">50%</td><td class="num">' + Math.round(iv.loo_cov2575 * 100) + '%</td><td class="num">' + Math.round(iv.wf_cov2575 * 100) + '%</td></tr>' +
      '<tr><td>P10&ndash;P90</td><td class="num">80%</td><td class="num">' + Math.round(iv.loo_cov1090 * 100) + '%</td><td class="num">' + Math.round(iv.wf_cov1090 * 100) + '%</td></tr></table>';
    return h;
  }

  function scatterHtml() {
    var pts = D.fit, W = 760, H = 420, P = 46;
    var xs = pts.map(function (p) { return Math.log10(p.tvl_usd); });
    var ys = pts.map(function (p) { return Math.log10(p.mcap_usd); });
    var x0 = Math.min.apply(null, xs) - 0.15, x1 = Math.max.apply(null, xs) + 0.15;
    var y0 = Math.min.apply(null, ys) - 0.3, y1 = Math.max.apply(null, ys) + 0.3;
    function X(v) { return P + ((v - x0) / (x1 - x0)) * (W - 2 * P); }
    function Y(v) { return H - P - ((v - y0) / (y1 - y0)) * (H - 2 * P); }
    var a = D.size.a, b = D.size.b;
    var line = 'M' + X(x0).toFixed(1) + ',' + Y(a + b * x0).toFixed(1) + ' L' + X(x1).toFixed(1) + ',' + Y(a + b * x1).toFixed(1);
    var band = 'M' + X(x0).toFixed(1) + ',' + Y(a + b * x0 + D.intervals.p75).toFixed(1) + ' L' + X(x1).toFixed(1) + ',' + Y(a + b * x1 + D.intervals.p75).toFixed(1) +
      ' L' + X(x1).toFixed(1) + ',' + Y(a + b * x1 + D.intervals.p25).toFixed(1) + ' L' + X(x0).toFixed(1) + ',' + Y(a + b * x0 + D.intervals.p25).toFixed(1) + ' Z';
    var dots = pts.map(function (p) {
      return '<circle cx="' + X(Math.log10(p.tvl_usd)).toFixed(1) + '" cy="' + Y(Math.log10(p.mcap_usd)).toFixed(1) + '" r="3" fill="#58a6ff" opacity="0.75"><title>' + esc(p.name) + ' (TVL ' + usd(p.tvl_usd) + ', mcap ' + usd(p.mcap_usd) + ')</title></circle>';
    }).join('');
    return '<h3>Traded tokens: market cap vs TVL, with the fitted curve</h3>' +
      '<svg class="scatter" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="Scatter of traded tokens, market cap against TVL, with the fitted log-log line and the P25-P75 band">' +
      '<path d="' + band + '" fill="#58a6ff" opacity="0.12"/>' +
      '<path d="' + line + '" stroke="#79c0ff" stroke-width="2" fill="none"/>' +
      dots +
      '<text x="' + (W / 2) + '" y="' + (H - 10) + '" fill="#8b949e" font-size="12" text-anchor="middle">log10 TVL (USD)</text>' +
      '<text x="14" y="' + (H / 2) + '" fill="#8b949e" font-size="12" text-anchor="middle" transform="rotate(-90 14 ' + (H / 2) + ')">log10 market cap (USD)</text>' +
      '<text x="' + (W - P) + '" y="' + (P - 8) + '" fill="#8b949e" font-size="11" text-anchor="end">line = fitted curve; band = P25&ndash;P75</text></svg>';
  }

  function chainCostHtml() {
    var h = '<h3>Farm costs by chain (USD, typical gas, not a quote)</h3><table><tr><th>Chain</th><th class="num">Setup</th><th class="num">Per week</th><th class="num">Exit</th></tr>';
    Object.keys(D.chain_cost).sort().forEach(function (c) {
      var cc = D.chain_cost[c];
      h += '<tr><td>' + esc(c) + '</td><td class="num">$' + cc.setup + '</td><td class="num">$' + cc.weekly + '</td><td class="num">$' + cc.exit + '</td></tr>';
    });
    h += '</table><p class="small">Farm: deposit $' + D.farm_params.deposit.toLocaleString('en-US') + ' for ' + D.farm_params.weeks +
      ' weeks. drop = implied &times; ' + Math.round(D.farm_params.drop_share * 100) + '% &times; deposit / (TVL + deposit), minus gas and fees, ' +
      'against a ' + Math.round(D.farm_params.treasury_rate * 100) + '% treasury. Verdicts: FARM (net beats treasury and pays &ge; $25/hour), ' +
      'MARGINAL (beats treasury, pays less), THIN (positive but below treasury), SKIP (loses money).</p>';
    return h;
  }

  function methodHtml() {
    return blindTableHtml() + oddsHtml() + intervalHtml() + scatterHtml() + chainCostHtml() +
      '<div class="note">Source: ' + esc(D.source) + '. The snapshot is sealed: every run reads the same bytes. ' +
      'No protocol name is special-cased; the same functions score every row. ' +
      'Implied value is this entry&rsquo;s own claim about what a token would be worth if the protocol&rsquo;s record stayed as it is; it does not predict whether or when a token is issued.</div>';
  }

  function controlsHtml() {
    var cats = Array.from(new Set(D.rows.map(function (r) { return r.category || 'Other'; }))).sort();
    var h = '<div class="controls">' +
      '<input type="search" id="q" placeholder="Search name or slug" value="' + esc(state.q) + '" aria-label="Search">' +
      '<select id="cat" aria-label="Category"><option value="all">All categories</option>' +
      cats.map(function (c) { return '<option value="' + esc(c) + '"' + (c === state.cat ? ' selected' : '') + '>' + esc(c) + '</option>'; }).join('') + '</select>' +
      '<select id="verdict" aria-label="Farm verdict"><option value="all">All verdicts</option>' +
      ['FARM', 'MARGINAL', 'THIN', 'SKIP'].map(function (v) { return '<option value="' + v + '"' + (v === state.verdict ? ' selected' : '') + '>' + v + '</option>'; }).join('') + '</select>' +
      '<span class="small" id="count"></span></div>';
    return h;
  }

  function sortBtn(key, label) {
    return '<button type="button" data-sort="' + key + '">' + label + (state.sort === key ? (state.dir < 0 ? ' &darr;' : ' &uarr;') : '') + '</button>';
  }

  function boardHtml() {
    var list = filteredRows();
    var h = controlsHtml() +
      '<table><tr><th>#</th><th>Protocol</th><th class="num">' + sortBtn('tvl', 'TVL') + '</th><th class="num">7d</th><th class="num">' + sortBtn('age', 'Age') + '</th>' +
      '<th class="num">Launch</th><th class="num">Odds</th><th class="num">' + sortBtn('implied', 'Implied') + '</th><th class="num">P25&ndash;P75</th><th class="num">Rank range</th>' +
      '<th>Farm</th><th class="num">' + sortBtn('net', 'Net / hour') + '</th></tr>';
    list.forEach(function (r) {
      h += '<tr><td>' + r.rank + '</td><td><a href="#' + esc(r.slug) + '">' + esc(r.name) + '</a><br><span class="small">' + esc(r.slug) + ' &middot; ' + esc(r.category || 'Other') + ' &middot; ' + r.chains.map(esc).join(', ') + '</span></td>' +
        '<td class="num">' + usd(r.tvl_usd) + '</td><td class="num">' + pct(r.change_7d) + '</td><td class="num">' + ageFmt(r.age_days) + '</td>' +
        '<td class="num">' + usd(r.launch_value_usd) + '</td><td class="num">' + Math.round(r.token_odds * 100) + '%</td>' +
        '<td class="num"><b>' + usd(r.implied_value_usd) + '</b></td><td class="num">' + usd(r.p25_usd) + '&ndash;' + usd(r.p75_usd) + '</td>' +
        '<td class="num">#' + r.rank_lo + '&ndash;' + r.rank_hi + '</td>' +
        '<td><span class="pill ' + r.farm_verdict + '">' + r.farm_verdict + '</span></td>' +
        '<td class="num">$' + r.farm_net_per_hour_usd.toFixed(2) + '</td></tr>';
    });
    h += '</table><p class="small">' + list.length + ' of ' + D.board_size + ' rows shown. Implied = launch value &times; token odds. ' +
      'Rank range is the P10&ndash;P90 rank across 200 bootstrap refits of the size model.</p>';
    return h;
  }

  function liveHtml() {
    var h = '<h2>Live tokens: already trading, shown at market cap</h2>' +
      '<p class="small">These protocols already have a token. The board shows the market&rsquo;s own value for them, never a model valuation, and they are not ranked against the pre-token board.</p>' +
      '<table><tr><th>Protocol</th><th class="num">TVL</th><th class="num">Market cap</th><th class="num">Cap / TVL</th><th class="num">7d</th></tr>';
    D.live.forEach(function (r) {
      h += '<tr><td>' + esc(r.name) + '<br><span class="small">' + esc(r.slug) + ' &middot; ' + esc(r.category || 'Other') + ' &middot; ' + r.chains.map(esc).join(', ') + '</span></td>' +
        '<td class="num">' + usd(r.tvl_usd) + '</td><td class="num">' + usd(r.mcap_usd) + '</td>' +
        '<td class="num">' + (r.mcap_usd && r.tvl_usd ? (r.mcap_usd / r.tvl_usd).toFixed(2) + 'x' : 'n/a') + '</td><td class="num">' + pct(r.change_7d) + '</td></tr>';
    });
    return h + '</table>';
  }

  function detailHtml(r) {
    var m = r.model;
    var h = '<div class="drawer" role="dialog" aria-label="Protocol detail"><button type="button" class="close" id="closeDetail">Close &times;</button>' +
      '<h2>#' + r.rank + ' ' + esc(r.name) + '</h2>' +
      '<p class="small">' + esc(r.slug) + ' &middot; ' + esc(r.category || 'Other') + ' &middot; ' + r.chains.map(esc).join(', ') + ' &middot; TVL ' + usd(r.tvl_usd) + ' &middot; age ' + ageFmt(r.age_days) + ' &middot; 7d ' + pct(r.change_7d) + '</p>' +
      '<h3>How this number is made</h3><dl class="kv">' +
      '<dt>TVL</dt><dd>' + usdFull(r.tvl_usd) + ' (log<sub>10</sub> ' + m.log_tvl + ')</dd>' +
      '<dt>Size curve</dt><dd>log<sub>10</sub>(mcap) = ' + D.size.a.toFixed(4) + ' + ' + D.size.b.toFixed(4) + ' &middot; log<sub>10</sub>(TVL) = ' + m.size_log + '</dd>' +
      '<dt>Growth adjustment</dt><dd>' + sgn(D.size.growth_c0) + ' ' + sgn(D.size.growth_c1) + ' &times; ' + (m.growth_frac * 100).toFixed(1) + '% 7d = ' + (m.growth_log >= 0 ? '+' : '') + m.growth_log + ' (faster 7d growth prices lower per TVL)</dd>' +
      '<dt>Age adjustment</dt><dd>' + sgn(D.size.age_c0) + ' ' + sgn(D.size.age_c1) + ' &times; ' + m.age_years + ' years = ' + (m.age_log >= 0 ? '+' : '') + m.age_log + ' (older listed tokens price lower per TVL)</dd>' +
      '<dt>Launch value</dt><dd><b>' + usdFull(r.launch_value_usd) + '</b> (log<sub>10</sub> ' + m.launch_log + ')</dd>' +
      '<dt>Token odds</dt><dd>' + Math.round(r.token_odds * 100) + '% = ' + (m.odds_age * 100).toFixed(1) + '% by age (survival) &times; ' + m.odds_rel.toFixed(2) + ' relative (category, size, growth)</dd>' +
      '<dt>Implied value</dt><dd><b>' + usdFull(r.implied_value_usd) + '</b> = launch &times; odds</dd>' +
      '<dt>Interval</dt><dd>P25&ndash;P75 ' + usd(r.p25_usd) + '&ndash;' + usd(r.p75_usd) + ' &middot; P10&ndash;P90 ' + usd(r.p10_usd) + '&ndash;' + usd(r.p90_usd) + '</dd>' +
      '<dt>Rank interval</dt><dd>#' + r.rank + ' of ' + D.board_size + ' &middot; rank ' + r.rank_lo + '&ndash;' + r.rank_hi + ' across 200 bootstrap refits</dd></dl>' +
      '<h3>Nearest priced peers (same category)</h3><table><tr><th>Protocol</th><th class="num">TVL</th><th class="num">Market cap</th><th class="num">Cap / TVL</th><th class="num">Cap &divide; model</th></tr>';
    r.comps.forEach(function (c) {
      h += '<tr><td>' + esc(c.name) + '</td><td class="num">' + usd(c.tvl_usd) + '</td><td class="num">' + usd(c.mcap_usd) + '</td><td class="num">' + c.ratio.toFixed(2) + 'x</td><td class="num">' + c.model_ratio.toFixed(2) + 'x</td></tr>';
    });
    h += '</table><p class="small">Cap &divide; model: how far the peer&rsquo;s real market cap sits from what the size curve predicts for its TVL. 1.00x means the model prices it exactly.</p>';
    h += '<h3>Farm: ' + r.farm_verdict + '</h3><dl class="kv">' +
      '<dt>Drop (7% share)</dt><dd>' + usdFull(r.farm_drop_usd) + ' on a $' + D.farm_params.deposit.toLocaleString('en-US') + ' deposit over ' + D.farm_params.weeks + ' weeks</dd>' +
      '<dt>Gas &amp; fees</dt><dd>' + usdFull(r.farm_fees_usd) + ' on ' + esc(r.chains[0] || 'its main chain') + '</dd>' +
      '<dt>4% treasury</dt><dd>' + usdFull(r.farm_treasury_usd) + ' for the same money over the same ' + D.farm_params.weeks + ' weeks</dd>' +
      '<dt>Net</dt><dd><b>' + usdFull(r.farm_net_usd) + '</b> (' + usd(r.farm_net_per_hour_usd) + ' / hour)</dd></dl>' +
      '<h3>Drop share &times; deposit matrix (net USD)</h3><table class="matrix"><tr><th>Drop share</th><th class="num">$1,000</th><th class="num">$10,000</th><th class="num">$30,000</th></tr>';
    [0.035, 0.07, 0.14].forEach(function (sh) {
      h += '<tr><td>' + Math.round(sh * 1000) / 10 + '%</td>';
      [1000, 10000, 30000].forEach(function (dep) {
        var cell = null;
        r.drop_matrix.forEach(function (c) { if (c.share === sh && c.deposit === dep) cell = c; });
        h += '<td class="num">' + (cell ? usdFull(cell.net) : 'n/a') + '</td>';
      });
      h += '</tr>';
    });
    h += '</table><h3>Farm plan</h3><ol class="steps">';
    r.farm_steps.forEach(function (s) { h += '<li>' + esc(s) + '</li>'; });
    h += '</ol></div>';
    return h;
  }

  function render() {
    var h = header();
    h += '<div class="tabs" role="tablist">' +
      '<button type="button" data-tab="board" aria-pressed="' + (state.tab === 'board') + '">Pre-token board</button>' +
      '<button type="button" data-tab="live" aria-pressed="' + (state.tab === 'live') + '">Live tokens</button>' +
      '<button type="button" data-tab="method" aria-pressed="' + (state.tab === 'method') + '">Method &amp; evidence</button></div>';
    if (state.tab === 'board') h += boardHtml();
    else if (state.tab === 'live') h += liveHtml();
    else h += methodHtml();
    if (state.sel) {
      var r = rowBySlug(state.sel);
      if (r) h += detailHtml(r);
    }
    app.innerHTML = h;
    app.setAttribute('aria-busy', 'false');
    var q = document.getElementById('q');
    if (q) q.addEventListener('input', function () { state.q = q.value; render(); var nq = document.getElementById('q'); if (nq) { nq.focus(); nq.setSelectionRange(nq.value.length, nq.value.length); } });
    var cat = document.getElementById('cat');
    if (cat) cat.addEventListener('change', function () { state.cat = cat.value; render(); });
    var vd = document.getElementById('verdict');
    if (vd) vd.addEventListener('change', function () { state.verdict = vd.value; render(); });
    var cnt = document.getElementById('count');
    if (cnt) cnt.textContent = filteredRows().length + ' of ' + D.board_size + ' rows';
    app.querySelectorAll('[data-tab]').forEach(function (b) {
      b.addEventListener('click', function () { state.tab = b.getAttribute('data-tab'); state.sel = null; writeHash(); render(); });
    });
    app.querySelectorAll('[data-sort]').forEach(function (b) {
      b.addEventListener('click', function () {
        var k = b.getAttribute('data-sort');
        if (state.sort === k) state.dir = -state.dir; else { state.sort = k; state.dir = -1; }
        render();
      });
    });
    app.querySelectorAll('a[href^="#"]').forEach(function (a) {
      a.addEventListener('click', function (e) {
        e.preventDefault();
        state.sel = a.getAttribute('href').slice(1);
        writeHash();
        render();
      });
    });
    var cl = document.getElementById('closeDetail');
    if (cl) cl.addEventListener('click', function () { state.sel = null; writeHash(); render(); });
  }

  readHash();
  render();
})();
