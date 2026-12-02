// Commands (each is one short run, so cron / Task Scheduler / a systemd timer can call them; state lives in state/):
//   node src/run.js plan   [--chain file.json] [--capital N] [--expiry DDMMYY]        print today's order list. Sends nothing.
//   node src/run.js enter  [--chain file.json] [--capital N] [--expiry DDMMYY] [--live]   place the main trade with limit orders (paper unless --live)
//   node src/run.js layers [--chain file.json] [--prev BTC15minAgo] [--live]          one 15-minute layer decision
//   node src/run.js status                                                            show the saved position and its liquidation distance
// LIVE needs ALL of: --live, env DELTA_LIVE=1, env DELTA_API_KEY, env DELTA_API_SECRET. Otherwise everything is paper.
const fs = require("fs"), path = require("path");
const S = require("./strategy.js"), { enter } = require("./exec.js"), { Delta } = require("./delta.js"), { Mock } = require("./mock.js");
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; }, has = k => process.argv.includes(k);
const root = path.join(__dirname, ".."), cfg = JSON.parse(fs.readFileSync(arg("--config", path.join(root, "config.json"))));
const STATE = path.join(root, "state", "position.json");
const f0 = v => Math.round(v).toLocaleString("en-US"), usd = v => (v < 0 ? "-$" : "$") + f0(Math.abs(v));

function expiryCode(now = new Date()) {                         // today's 12:00 UTC expiry in DDMMYY
  const d = new Date(now); return String(d.getUTCDate()).padStart(2, "0") + String(d.getUTCMonth() + 1).padStart(2, "0") + String(d.getUTCFullYear()).slice(2);
}
async function getBroker() {
  const live = has("--live") && process.env.DELTA_LIVE === "1";
  if (has("--live") && !live) throw new Error("--live given but env DELTA_LIVE=1 is not set: refusing");
  const D = new Delta(cfg);
  if (live && !D.hasKeys) throw new Error("live mode needs DELTA_API_KEY and DELTA_API_SECRET in the environment");
  return { live, D };
}
async function loadChain(D) {
  if (arg("--chain")) return JSON.parse(fs.readFileSync(arg("--chain")));
  return D.chain(arg("--expiry", expiryCode()));
}
async function capital(live, D) {
  if (arg("--capital")) return Number(arg("--capital"));
  if (live && cfg.capital.useWalletBalance) { const e = await D.equity(); if (e) return e; }
  return cfg.capital.dryRunCapital;
}
// paper runs use a simulated clock so a dry run finishes in a second instead of waiting 30 minutes
function paperClock(live) { if (live) return {}; let t = 0; return { clock: () => t, sleep: async () => { t += 5000; } }; }
function table(legs) { return legs.map(l => `  ${l.side > 0 ? "BUY " : "SELL"} ${l.c ? "C" : "P"}-${l.K}  x${l.n}  @ ${l.e.toFixed(1)}`).join("\n"); }

async function plan() {
  const { live, D } = await getBroker(), chain = await loadChain(D), spot = chain.spot, cap = await capital(live, D);
  const m = S.chooseMain(chain, spot, cfg);
  if (!m.ok) { console.log("NO TRADE today:", m.why); return null; }
  const sz = S.sizeLegs(m.legs, cap, cfg);
  console.log(`Capital ${usd(cap)}  BTC ${f0(spot)}  | structure meets cap: ${m.capOK}, meets min profit: ${m.met}`);
  console.log(`Size x${sz.size.toFixed(2)} (40% rule factor ${sz.factor.toFixed(2)}${sz.hardCapped ? ", HARD LOT CAP applied" : ""})`);
  console.log(table(sz.legs));
  console.log(`Net credit ${usd(sz.credit)} (before fees) | worst case at expiry ${usd(sz.worstCase)} = ${sz.worstCasePct.toFixed(1)}% of capital (limit ${cfg.capital.worstCaseMaxPctOfCapital}%)`);
  if (sz.worstCasePct > cfg.capital.worstCaseMaxPctOfCapital + 0.5) { console.log("REFUSING: worst case above the limit"); return null; }
  return { m, sz, chain, cap, spot };
}
async function doEnter() {
  const p = await plan(); if (!p) return;
  const { live, D } = await getBroker(), broker = live ? D : new Mock(p.chain, { fillRate: 0.5 });
  console.log(live ? "LIVE ORDERS" : "PAPER (no orders sent)");
  const res = await enter(broker, p.sz.legs, cfg, Object.assign({ say: s => console.log("  " + s), run: Date.now().toString(36), isKilled: () => fs.existsSync(cfg.safety.killSwitchFile) }, paperClock(live)));
  console.log("fills:", res.fills.map(x => `${x.side > 0 ? "B" : "S"} ${x.c ? "C" : "P"}${x.K} ${x.filled}/${x.planned}`).join(" | "));
  if (res.trim.length) console.log("WARNING: shorts exceed longs on", res.trim.map(t => (t.isC ? "call" : "put") + " side by " + t.excess).join(", "), "- reduce those shorts by hand");
  fs.mkdirSync(path.dirname(STATE), { recursive: true });
  fs.writeFileSync(STATE, JSON.stringify({ day: new Date().toISOString().slice(0, 10), live, capital: p.cap, spot: p.spot, legs: p.sz.legs.map(l => ({ c: l.c, K: l.K, side: l.side, n: l.n, e: l.e, symbol: l.o.symbol })), fills: res.fills, layers: [], layerState: { last: { P: -1e12, C: -1e12 }, risk: 0 } }, null, 2));
}
async function doLayers() {
  const { live, D } = await getBroker(), chain = await loadChain(D), st = JSON.parse(fs.readFileSync(STATE)), now = Math.floor(Date.now() / 1000);
  const spot = chain.spot, prev = Number(arg("--prev", NaN)); if (!(prev > 0)) throw new Error("pass --prev <BTC price 15 minutes ago>");
  const hrsLeft = (Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate(), 12) / 1000 - now) / 3600;
  const L = cfg.layers; if (!L.enabled || hrsLeft > L.fromHoursBeforeExpiry || hrsLeft < L.untilHoursBeforeExpiry) { console.log("outside the layer window"); return; }
  const d = S.layerDecision(now, { now: spot, prev }, spot, chain, st.capital, cfg, st.layerState);
  if (!d) { console.log("no layer"); return; }
  console.log(`LAYER ${d.sd}: sell ${d.isC ? "C" : "P"}-${d.Ks} / buy ${d.isC ? "C" : "P"}-${d.Kl} x${d.n}, credit ${d.credit.toFixed(1)}`);
  const broker = live ? D : new Mock(chain, { fillRate: 1 }), res = await enter(broker, d.legs, cfg, { say: s => console.log("  " + s), run: "L" + now });
  st.layers.push({ t: now, d: { sd: d.sd, Ks: d.Ks, Kl: d.Kl, n: d.n }, fills: res.fills }); st.layerState.last[d.sd] = now; st.layerState.risk += L.riskPerLayerPctOfCapital;
  fs.writeFileSync(STATE, JSON.stringify(st, null, 2));
}
function status() {
  const st = JSON.parse(fs.readFileSync(STATE)), lot = cfg.main.lotBtc;
  const legs = st.legs.map(l => Object.assign({}, l, { n: (st.fills.find(x => x.c === l.c && x.K === l.K && x.side === l.side) || { filled: 0 }).filled })).filter(l => l.n > 0);
  const W = S.worstCase(legs, lot).W, liqLoss = st.capital - 0.75 * W;
  console.log(`Position ${st.day} (${st.live ? "live" : "paper"}): worst case ${usd(W)} (${(W / st.capital * 100).toFixed(1)}% of capital); Delta liquidation (assumed) at an open loss of ${usd(liqLoss)}; alert at ${usd(liqLoss * cfg.safety.liquidationAlertAtPctOfLiquidationLoss / 100)}`);
}
const cmd = process.argv[2];
({ plan, enter: doEnter, layers: doLayers, status }[cmd] || (() => console.log("usage: node src/run.js plan|enter|layers|status [--live]")))()
  ?.catch?.(e => { console.error("ERROR:", e.message); process.exit(1); });
