// Limit-order engine as a step machine. stepOnce() advances one round (poll, re-price, send) and touches no clock, file or network
// except through `broker`, so it runs identically in the CLI, in tests and inside a Cloudflare Durable Object.
// Rules: only limit orders; long (protective) legs first; shorts only up to the long lots already filled on that side (tail always
// bounded); the limit price walks from mid toward the other side and never beyond mark +/- maxSlippageFromMarkPct.
const roundTick = (p, tick, up) => { const t = tick || 0.5, v = Math.max(t, (up ? Math.ceil(p / t - 1e-9) : Math.floor(p / t + 1e-9)) * t); return Math.round(v * 1e6) / 1e6; };

// legs: [{c,K,side,n,o:{symbol,productId,bid,ask,mark,tick}}]
const makeState = (legs, startMs, cfg, run = "r") => ({ run, orders: 0, deadline: startMs + cfg.schedule.entryDeadlineMin * 60000, done: false,
  st: legs.map(l => ({ l, filled: 0, sent: 0, id: null, step: 0, t0: 0, lastFilled: 0, dead: false })) });

async function stepOnce(S, broker, cfg, now, say = () => {}, killed = false) {
  const O = cfg.orders, st = S.st, stepMs = O.stepSec * 1000;
  const longsFilled = isC => st.filter(x => x.l.c === isC && x.l.side > 0).reduce((t, x) => t + x.filled, 0);
  const committed = y => y.id ? y.sent : y.filled;
  const price = x => {
    const q = x.l.o, buy = x.l.side > 0, mark = q.mark || (q.bid + q.ask) / 2, mid = (q.bid + q.ask) / 2 || mark, half = Math.max((q.ask - q.bid) / 2, mark * 0.005);
    const lim = buy ? mark * (1 + O.maxSlippageFromMarkPct / 100) : mark * (1 - O.maxSlippageFromMarkPct / 100);
    const p = buy ? mid + x.step * O.stepFractionOfHalfSpread * half : mid - x.step * O.stepFractionOfHalfSpread * half;
    const capped = buy ? Math.min(p, lim) : Math.max(p, lim); x.atLimit = capped !== p; return roundTick(capped, q.tick, buy);
  };
  const poll = async x => { const r = await broker.order(x.id); x.filled += r.filled - x.lastFilled; x.lastFilled = r.filled; return r; };
  if (killed || now >= S.deadline) {                              // stop: cancel everything resting, then finish
    for (const x of st) if (x.id) { await broker.cancel(x.id, x.l.o.productId); await poll(x); x.id = null; }
    S.done = true; S.why = killed ? "kill switch" : "deadline"; return S;
  }
  for (const x of st) if (x.id) { const r = await poll(x); if (r.status === "filled") { x.id = null; x.lastFilled = 0; } }
  for (const x of st) {
    if (x.dead || x.filled >= x.l.n) continue;
    if (x.id) {
      if (now - x.t0 < stepMs) continue;
      await broker.cancel(x.id, x.l.o.productId); await poll(x); x.id = null; x.lastFilled = 0; x.step++;
      if (x.filled >= x.l.n) continue;
    }
    let remain = x.l.n - x.filled;
    if (x.l.side < 0 && O.shortsOnlyUpToFilledLongsPerSide) {
      const others = st.filter(y => y.l.c === x.l.c && y.l.side < 0 && y !== x).reduce((t, y) => t + committed(y), 0);
      remain = Math.min(remain, longsFilled(x.l.c) - others - x.filled);
    }
    if (remain <= 0) continue;
    if (S.orders >= cfg.safety.maxOrdersPerRun) { say("order budget used up"); x.dead = true; continue; }
    const p = price(x); S.orders++;
    const r = await broker.place({ productId: x.l.o.productId, symbol: x.l.o.symbol, side: x.l.side > 0 ? "buy" : "sell", size: remain, price: p,
      clientId: `bm-${S.run}-${x.l.c ? "C" : "P"}${x.l.K}-${x.l.side > 0 ? "B" : "S"}-${S.orders}` });
    x.id = r.id; x.sent = x.filled + remain; x.t0 = now; x.lastFilled = 0;
    say(`${x.l.side > 0 ? "BUY " : "SELL"} ${x.l.c ? "C" : "P"}-${x.l.K} x${remain} limit ${p}${x.atLimit ? " (at slippage limit)" : ""}`);
  }
  if (st.every(x => x.filled >= x.l.n || x.dead)) { S.done = true; S.why = "complete"; }
  return S;
}
function result(S) {
  const st = S.st, lo = isC => st.filter(x => x.l.c === isC && x.l.side > 0).reduce((t, x) => t + x.filled, 0), trim = [];
  for (const isC of [true, false]) { const so = st.filter(x => x.l.c === isC && x.l.side < 0).reduce((t, x) => t + x.filled, 0); if (so > lo(isC)) trim.push({ isC, excess: so - lo(isC) }); }
  return { fills: st.map(x => ({ c: x.l.c, K: x.l.K, side: x.l.side, planned: x.l.n, filled: x.filled, symbol: x.l.o.symbol })), orders: S.orders, trim };
}
// CLI/test wrapper: loop stepOnce with an injectable clock
async function enter(broker, legs, cfg, hooks = {}) {
  const say = hooks.say || (() => {}), clock = hooks.clock || (() => Date.now()), nap = hooks.sleep || (ms => new Promise(r => setTimeout(r, ms)));
  const c2 = hooks.stepSec ? Object.assign({}, cfg, { orders: Object.assign({}, cfg.orders, { stepSec: hooks.stepSec }) }) : cfg;
  const S = makeState(legs, clock(), c2, hooks.run || "r");
  while (!S.done) { await stepOnce(S, broker, c2, clock(), say, !!(hooks.isKilled && hooks.isKilled())); if (!S.done) await nap(Math.min(c2.orders.stepSec * 1000, 2000)); }
  return result(S);
}
module.exports = { enter, makeState, stepOnce, result };
