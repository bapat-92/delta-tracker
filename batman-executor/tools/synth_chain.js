// Writes a synthetic BTC option chain (Black-Scholes, flat vol, 12 h to expiry) for offline dry runs and tests.
//   node tools/synth_chain.js 84000 > test/chain.json
const spot = Number(process.argv[2] || 84000), vol = Number(process.argv[3] || 0.45), T = 12 / 24 / 365, step = 200;
const N = x => { const t = 1 / (1 + 0.2316419 * Math.abs(x)), d = 0.3989423 * Math.exp(-x * x / 2), p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274)))); return x > 0 ? 1 - p : p; };
const px = (c, K) => { const sd = vol * Math.sqrt(T), d1 = (Math.log(spot / K) + 0.5 * sd * sd) / sd, d2 = d1 - sd; return c ? spot * N(d1) - K * N(d2) : K * N(-d2) - spot * N(-d1); };
const calls = [], puts = []; let id = 1;
for (let K = Math.floor(spot * 0.85 / step) * step; K <= spot * 1.15; K += step) for (const c of [true, false]) {
  const m = Math.max(px(c, K), 0.5), h = 0.02 * m, o = { strike: K, mark: +m.toFixed(2), bid: +Math.max(m - h, 0).toFixed(2), ask: +(m + h).toFixed(2), delta: null, symbol: `${c ? "C" : "P"}-BTC-${K}-021226`, productId: id++, tick: 0.1 };
  (c ? calls : puts).push(o);
}
console.log(JSON.stringify({ spot, calls, puts }));
