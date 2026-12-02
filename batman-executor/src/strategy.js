// Pure functions: choose today's structure, size it, check the 40% rule. No network, no keys.
const SEL = require("../vendor/selection.js");

// P&L at expiry for a list of legs {c, K, side(+1 buy / -1 sell), n lots, e entry price}
const legPay = (l, S, lot) => l.n * lot * ((l.c ? Math.max(S - l.K, 0) : Math.max(l.K - S, 0)) - l.e) * l.side;
function worstCase(legs, lot) {                      // piecewise linear: it is enough to test 0, every strike and far above
  const ks = legs.map(l => l.K), pts = [0, ...ks, 3 * Math.max(...ks)];
  let min = Infinity, at = 0; pts.forEach(S => { const v = legs.reduce((t, l) => t + legPay(l, S, lot), 0); if (v < min) { min = v; at = S; } });
  return { W: Math.max(0, -min), at };               // W = largest loss at expiry before fees
}
const PLAN_INDEX = { "Keep lots": 0, "Batman-like": 1, "Max profit": 2 };

// chain: {calls:[{strike,bid,ask,mark,symbol,productId}], puts:[...]}
function chooseMain(chain, spot, cfg) {
  const m = cfg.main, lot = m.lotBtc;
  const p = { sold: m.baseSold, bought: m.baseBought, lot, lev: m.leverage, minPct: m.minProfitPctOfMargin, balanced: false,
              equi: m.equidistant ? { tol: m.strikeStep } : undefined };
  const best = SEL.batmanSearch(chain, spot, p)[0];
  if (!best) return { ok: false, why: "no batman combination meets the minimum profit at this price" };
  best.capBase = best.margin; best.capDollar = m.wingCapPctOfMargin / 100 * best.margin;
  const pr = SEL.protectSearch(best, chain, spot, m.wingCapPctOfMargin, lot, m.minProfitPctOfMargin / 100 * best.margin);
  const pl = pr.plans[PLAN_INDEX[m.wingPlan]];
  if (!pl || pl.none) return { ok: false, why: "no bounded structure with wings exists" };
  if (m.requireCapMet && !pl.capOK) return { ok: false, why: "wing cap cannot be met (requireCapMet is on)" };
  if (m.requireMinProfit && !pl.met) return { ok: false, why: "minimum profit not met after fees (requireMinProfit is on)" };
  const legs = [{ c: true, K: best.callShort.strike, side: -1, n: pl.sold, e: best.callShort.bid, o: best.callShort },
                { c: false, K: best.putShort.strike, side: -1, n: pl.sold, e: best.putShort.bid, o: best.putShort }];
  if (pl.bought > 0) legs.push({ c: true, K: best.callLong.strike, side: 1, n: pl.bought, e: best.callLong.ask, o: best.callLong },
                                { c: false, K: best.putLong.strike, side: 1, n: pl.bought, e: best.putLong.ask, o: best.putLong });
  for (const w of pl.ws) legs.push({ c: w.c, K: w.K, side: 1, n: w.n, e: w.e, o: w.o });
  return { ok: true, legs, base: { sold: pl.sold, bought: pl.bought }, met: pl.met, capOK: pl.capOK, atSpot: pl.atSpot, margin: pl.margin };
}

// Scale lab lots to today's capital, then shrink so the worst case at expiry is <= worstCaseMaxPctOfCapital of capital.
function sizeLegs(legs, capital, cfg, extraLegs = []) {
  const lot = cfg.main.lotBtc, size0 = capital / cfg.capital.baseCapital;
  let sized = legs.map(l => Object.assign({}, l, { n: Math.round(l.n * size0) })).filter(l => l.n > 0);
  const all = () => sized.concat(extraLegs), cap = cfg.capital.worstCaseMaxPctOfCapital / 100 * capital;
  const wc0 = worstCase(all(), lot).W; let factor = 1;
  if (wc0 > cap) { factor = cap / wc0; sized = sized.map(l => Object.assign({}, l, { n: Math.floor(l.n * factor) })).filter(l => l.n > 0); }
  const hard = cfg.safety.maxLotsPerLegHardCap, capped = sized.some(l => l.n > hard);
  if (capped) { const f = hard / Math.max(...sized.map(l => l.n)); sized = sized.map(l => Object.assign({}, l, { n: Math.max(1, Math.floor(l.n * f)) })); }
  // rounding can break "bought >= sold" per side; trim shorts if needed
  for (const isC of [true, false]) {
    const lo = sized.filter(l => l.c === isC && l.side > 0).reduce((t, l) => t + l.n, 0), sh = sized.filter(l => l.c === isC && l.side < 0);
    const so = sh.reduce((t, l) => t + l.n, 0);
    if (so > lo && sh.length) sh[0].n -= (so - lo);
  }
  const wc = worstCase(all(), lot);
  return { legs: sized, size: size0 * factor * (capped ? hard / Math.max(...legs.map(l => l.n * size0)) : 1), factor, hardCapped: capped,
           worstCase: wc.W, worstCasePct: wc.W / capital * 100, credit: sized.reduce((t, l) => t - l.side * l.n * lot * l.e, 0) };
}

// Layers: one decision per 15-minute tick. state = {last:{P,C}, risk}; closes = {now, prev} BTC prices 15 min apart
function layerDecision(t, closes, spotOpen, chain, capital, cfg, state) {
  const L = cfg.layers, lot = cfg.main.lotBtc;
  const m = (closes.now / closes.prev - 1) * 100, sd = m <= -L.triggerMovePct ? "P" : m >= L.triggerMovePct ? "C" : null;
  if (!sd) return null;
  if (t - state.last[sd] < L.cooldownMinSameSide * 60 || state.risk + L.riskPerLayerPctOfCapital > L.allLayersPctOfCapital + 1e-9) return null;
  const isC = sd === "C", step = cfg.main.strikeStep, sp = spotOpen;
  const Ks = isC ? Math.ceil(sp * (1 + L.distanceFromPricePct / 100) / step) * step : Math.floor(sp * (1 - L.distanceFromPricePct / 100) / step) * step;
  const Kl = isC ? Math.ceil((Ks + sp * L.widthPct / 100) / step) * step : Math.floor((Ks - sp * L.widthPct / 100) / step) * step;
  const side = isC ? chain.calls : chain.puts, sh = side.find(o => o.strike === Ks), lg = side.find(o => o.strike === Kl);
  if (!sh || !lg || !(sh.bid > 0) || !(lg.ask > 0)) return null;
  const cr = sh.bid - lg.ask, w = Math.abs(Kl - Ks); if (!(cr > 0) || w <= cr) return null;
  const cap = capital * (L.capitalBase ? 1 : 1);
  const n = Math.floor(L.riskPerLayerPctOfCapital / 100 * cap / ((w - cr) * lot)); if (n < 1) return null;
  return { sd, isC, Ks, Kl, n, credit: cr, legs: [{ c: isC, K: Ks, side: -1, n, e: sh.bid, o: sh }, { c: isC, K: Kl, side: 1, n, e: lg.ask, o: lg }] };
}
module.exports = { worstCase, chooseMain, sizeLegs, layerDecision, feeOpt: SEL.feeOpt };
