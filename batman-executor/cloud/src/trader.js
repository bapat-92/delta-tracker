// Durable Object: one instance holds all state and is the only thing that talks to Delta, so ticks are serialised (no double orders).
// The Worker's cron (every minute) calls /tick. Nothing here ever runs without the stored switches: auto-entry must be armed, and live
// orders additionally need mode = live AND the API-key secrets. Default is paper.
import cfg from "../../config.json";
import S from "../../src/strategy.js";
import X from "../../src/exec.js";
import { Delta } from "./delta_w.js";
import { Paper } from "./paper.js";

const DAY = 86400, J = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const code = d => String(d.getUTCDate()).padStart(2, "0") + String(d.getUTCMonth() + 1).padStart(2, "0") + String(d.getUTCFullYear()).slice(2);
const hm = h => { const [a, b] = h.split(":").map(Number); return a * 60 + (b || 0); };
const C = Object.assign({}, cfg, { orders: Object.assign({}, cfg.orders, { stepSec: 60, stepFractionOfHalfSpread: 0.5, _cloud: "cron ticks once per minute, so the re-price step is 60 s" }) });

export class Trader {
  constructor(state, env) { this.ds = state; this.env = env; }
  async load() {
    this.s = (await this.ds.storage.get("s")) || { mode: "paper", auto: false, killed: false, capitalPaper: C.capital.dryRunCapital, run: null, layers: null, paperOrders: {}, log: [], history: [] };
    return this.s;
  }
  async save() { this.s.log = this.s.log.slice(-300); await this.ds.storage.put("s", this.s); }
  say(m) { this.s.log.push(new Date().toISOString().slice(0, 19) + "Z " + m); }
  live() { return this.s.mode === "live" && new Delta(C, this.env).hasKeys; }
  async fetch(req) {
    await this.load(); const u = new URL(req.url), p = u.pathname, body = req.method === "POST" ? await req.json().catch(() => ({})) : {};
    try {
      if (p === "/status") return J(this.status());
      if (p === "/plan") return J(await this.plan());
      if (p === "/tick") { await this.tick(Date.now()); await this.save(); return J({ ok: true }); }
      if (p === "/auto") { this.s.auto = !!body.on; this.say("auto-entry " + (this.s.auto ? "ARMED (" + this.s.mode + ")" : "off")); }
      else if (p === "/mode") {
        if (body.mode === "live") { if (body.confirm !== "LIVE") return J({ error: "type LIVE to confirm" }, 400); if (!new Delta(C, this.env).hasKeys) return J({ error: "no API keys set as Worker secrets" }, 400); }
        this.s.mode = body.mode === "live" ? "live" : "paper"; this.say("mode set to " + this.s.mode); if (this.s.mode === "paper") this.s.paperOrders = {};
      }
      else if (p === "/kill") { this.s.killed = true; this.s.auto = false; this.say("KILL SWITCH on: auto-entry off, resting orders will be cancelled"); await this.tick(Date.now()); }
      else if (p === "/resume") { this.s.killed = false; this.say("kill switch cleared (auto-entry stays off until you arm it)"); }
      else if (p === "/capital") { this.s.capitalPaper = Math.max(500, Number(body.capital) || C.capital.dryRunCapital); this.say("paper capital " + this.s.capitalPaper); }
      else if (p === "/enter") { if (body.confirm !== "ENTER") return J({ error: "type ENTER to confirm" }, 400); await this.startRun(Date.now(), true); }
      else return J({ error: "not found" }, 404);
      await this.save(); return J(this.status());
    } catch (e) { this.say("ERROR " + e.message); await this.save(); return J({ error: e.message }, 500); }
  }
  status() {
    const s = this.s, r = s.run, out = { mode: s.mode, live: this.live(), keysSet: new Delta(C, this.env).hasKeys, auto: s.auto, killed: s.killed, capitalPaper: s.capitalPaper, now: new Date().toISOString(), log: s.log.slice(-60), history: s.history.slice(-14), config: { limitPct: C.capital.worstCaseMaxPctOfCapital, maxLots: C.safety.maxLotsPerLegHardCap, entryUtc: C.schedule.entryUtc } };
    if (r) { const res = X.result(r.S); out.run = { day: r.day, live: r.live, done: r.S.done, why: r.S.why, capital: r.capital, spot: r.spot, worstCase: r.worstCase, worstCasePct: r.worstCasePct, fills: res.fills, orders: res.orders, trim: res.trim, openLoss: r.openLoss, liqLoss: r.liqLoss, alert: r.alert }; }
    if (s.layers) out.layers = { day: s.layers.day, risk: s.layers.risk, runs: s.layers.runs.map(x => ({ at: x.at, d: x.d, done: x.S.done, fills: X.result(x.S).fills })) };
    return out;
  }
  async chainAndCapital(live) {
    const D = new Delta(C, this.env), chain = await D.chain(code(new Date()));
    if (!chain.calls.length) throw new Error("no option chain returned for today's expiry (" + code(new Date()) + ")");
    let cap = this.s.capitalPaper; if (live && C.capital.useWalletBalance) { const e = await D.equity(); if (e) cap = e; }
    return { D, chain, cap };
  }
  async plan() {
    const { chain, cap } = await this.chainAndCapital(this.live()), m = S.chooseMain(chain, chain.spot, C);
    if (!m.ok) return { trade: false, why: m.why, spot: chain.spot, capital: cap };
    const z = S.sizeLegs(m.legs, cap, C);
    return { trade: true, spot: chain.spot, capital: cap, size: z.size, factor: z.factor, hardCapped: z.hardCapped, worstCase: z.worstCase, worstCasePct: z.worstCasePct, credit: z.credit, meetsCap: m.capOK, meetsMinProfit: m.met,
      legs: z.legs.map(l => ({ side: l.side > 0 ? "BUY" : "SELL", type: l.c ? "C" : "P", strike: l.K, lots: l.n, price: +l.e.toFixed(2), symbol: l.o.symbol })) };
  }
  broker(chain) { const live = this.live(); if (live) { const D = new Delta(C, this.env); return { live, b: { place: o => D.place(o), cancel: (id, pid) => D.cancel(id, pid), order: id => D.order(id) } }; } const P = new Paper(chain, this.s.paperOrders); return { live, b: P, P }; }
  refresh(Sx, chain) { const all = [...chain.calls, ...chain.puts]; for (const x of Sx.st) { const q = all.find(o => o.symbol === x.l.o.symbol); if (q) Object.assign(x.l.o, { bid: q.bid, ask: q.ask, mark: q.mark }); } }
  async startRun(now, manual) {
    const day = new Date(now).toISOString().slice(0, 10), { chain, cap } = await this.chainAndCapital(this.live());
    const m = S.chooseMain(chain, chain.spot, C); if (!m.ok) { this.say("no trade today: " + m.why); this.s.run = { day, S: { st: [], done: true, why: "no trade: " + m.why, orders: 0 }, spot: chain.spot, capital: cap }; return; }
    const z = S.sizeLegs(m.legs, cap, C);
    if (z.worstCasePct > C.capital.worstCaseMaxPctOfCapital + 0.5) { this.say("REFUSED: worst case " + z.worstCasePct.toFixed(1) + "% of capital"); this.s.run = { day, S: { st: [], done: true, why: "refused: worst case above limit", orders: 0 }, spot: chain.spot, capital: cap }; return; }
    const live = this.live(); this.say(`${manual ? "MANUAL " : ""}ENTRY (${live ? "LIVE" : "paper"}) capital ${Math.round(cap)} BTC ${Math.round(chain.spot)} worst case ${z.worstCasePct.toFixed(1)}%`);
    this.s.run = { day, live, capital: cap, spot: chain.spot, worstCase: z.worstCase, worstCasePct: z.worstCasePct, S: X.makeState(z.legs, now, C, day.replace(/-/g, "")) };
    this.s.layers = { day, last: { P: -1e12, C: -1e12 }, risk: 0, runs: [], slot: null };
  }
  async tick(now) {
    const s = this.s, d = new Date(now), day = d.toISOString().slice(0, 10), mins = d.getUTCHours() * 60 + d.getUTCMinutes();
    if (s.run && s.run.day !== day) { s.history.push({ day: s.run.day, live: s.run.live, why: s.run.S.why, worstCasePct: s.run.worstCasePct, fills: s.run.S.st.length ? X.result(s.run.S).fills.filter(f => f.filled).length + " legs filled" : "" }); s.run = null; s.layers = null; s.paperOrders = {}; }
    const needChain = (s.run && !s.run.S.done) || (s.layers && s.layers.runs.some(x => !x.S.done)) || s.killed || s.auto;
    if (!needChain && !s.run) return;
    const entry = hm(C.schedule.entryUtc);
    if (!s.killed && s.auto && !s.run && mins >= entry && mins < entry + C.schedule.entryDeadlineMin) await this.startRun(now, false);
    if (!s.run && !(s.layers && s.layers.runs.length)) return;
    const { D, chain } = await this.chainAndCapital(this.live()), { live, b, P } = this.broker(chain), L = C.layers;
    const sayr = m => this.say(m);
    if (s.run && !s.run.S.done) { this.refresh(s.run.S, chain); await X.stepOnce(s.run.S, b, C, now, sayr, s.killed); if (s.run.S.done) { const r = X.result(s.run.S); this.say(`entry ${s.run.S.why}: ` + r.fills.map(f => `${f.side > 0 ? "B" : "S"} ${f.c ? "C" : "P"}${f.K} ${f.filled}/${f.planned}`).join(" | ")); if (r.trim.length) this.say("WARNING shorts exceed longs: reduce by hand " + JSON.stringify(r.trim)); } }
    // layers: one decision per 15-minute slot, only after the main entry, inside the layer window
    const untilMin = hm(C.schedule.expiryUtc) - L.untilHoursBeforeExpiry * 60;
    if (!s.killed && s.auto && L.enabled && s.run && s.run.S.st.length && s.layers && mins >= entry && mins < untilMin && d.getUTCMinutes() % L.scanEveryMin === 0 && s.layers.slot !== mins) {
      s.layers.slot = mins; const prev = await D.btcCloseAt(Math.floor(now / 1000) - 900);
      if (prev) { const dec = S.layerDecision(Math.floor(now / 1000), { now: chain.spot, prev }, chain.spot, chain, s.run.capital, C, s.layers);
        if (dec) { this.say(`LAYER ${dec.sd}: sell ${dec.isC ? "C" : "P"}-${dec.Ks} / buy ${dec.isC ? "C" : "P"}-${dec.Kl} x${dec.n}`); s.layers.last[dec.sd] = Math.floor(now / 1000); s.layers.risk += L.riskPerLayerPctOfCapital;
          s.layers.runs.push({ at: new Date(now).toISOString().slice(11, 16), d: { sd: dec.sd, Ks: dec.Ks, Kl: dec.Kl, n: dec.n, credit: dec.credit }, S: X.makeState(dec.legs, now, C, "L" + mins) }); } }
    }
    if (s.layers) for (const lr of s.layers.runs) if (!lr.S.done) { this.refresh(lr.S, chain); await X.stepOnce(lr.S, b, C, now, sayr, s.killed); }
    if (P) s.paperOrders = P.orders;
    // watch: open loss from marks vs the assumed Delta liquidation level (alert only, never an order)
    if (s.run && s.run.S.st.length) this.watch(chain);
  }
  watch(chain) {
    const r = this.s.run, all = [...chain.calls, ...chain.puts], legs = [], lot = C.main.lotBtc;
    const add = Sx => { for (const x of Sx.st) if (x.filled > 0) legs.push({ c: x.l.c, K: x.l.K, side: x.l.side, n: x.filled, e: x.l.e, o: x.l.o }); };
    add(r.S); (this.s.layers ? this.s.layers.runs : []).forEach(lr => add(lr.S)); if (!legs.length) return;
    const W = S.worstCase(legs, lot).W; let mtm = 0; for (const l of legs) { const q = all.find(o => o.symbol === l.o.symbol); if (q) mtm += l.side * (q.mark - l.e) * l.n * lot; }
    r.openLoss = Math.max(0, -mtm); r.liqLoss = r.capital - 0.75 * W; const thr = r.liqLoss * C.safety.liquidationAlertAtPctOfLiquidationLoss / 100;
    if (r.openLoss >= thr && !r.alert) { r.alert = true; this.say(`ALERT open loss ${Math.round(r.openLoss)} reached ${C.safety.liquidationAlertAtPctOfLiquidationLoss}% of the assumed liquidation loss ${Math.round(r.liqLoss)}`); }
  }
}
