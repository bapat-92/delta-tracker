const assert = require("assert"), fs = require("fs"), path = require("path");
const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, "../config.json"))), S = require("../src/strategy.js"), { enter } = require("../src/exec.js"), { Mock } = require("../src/mock.js");
const chain = JSON.parse(fs.readFileSync(path.join(__dirname, "chain.json"))); let ok = 0; const t = (n, f) => Promise.resolve(f()).then(() => { ok++; console.log("ok  " + n); });
(async () => {
  const m = S.chooseMain(chain, chain.spot, cfg); assert(m.ok);
  await t("worst case at expiry <= 40% of capital for every capital", () => { for (const cap of [2000, 6500, 25000, 100000]) { const z = S.sizeLegs(m.legs, cap, cfg); assert(z.worstCasePct <= 40.01, cap + " -> " + z.worstCasePct); } });
  await t("tail bounded: longs >= shorts on each side after sizing", () => { const z = S.sizeLegs(m.legs, 50000, cfg); for (const c of [true, false]) { const lo = z.legs.filter(l => l.c === c && l.side > 0).reduce((a, l) => a + l.n, 0), so = z.legs.filter(l => l.c === c && l.side < 0).reduce((a, l) => a + l.n, 0); assert(lo >= so, "side " + c); } });
  await t("hard lot cap respected", () => { const z = S.sizeLegs(m.legs, 1e7, cfg); assert(z.legs.every(l => l.n <= cfg.safety.maxLotsPerLegHardCap)); });
  const z = S.sizeLegs(m.legs, 6500, cfg);
  for (const [name, opts] of [["full fills", { fillRate: 1 }], ["half fills per poll", { fillRate: 0.5 }], ["thin depth (300 lots/poll)", { fillRate: 1, depth: 300 }]]) {
    await t("limit-order entry, " + name + ": never sells beyond filled longs; only limit orders", async () => {
      const br = new Mock(chain, opts); let clock = 0; const sleepFn = async () => { clock += 5000; };
      const res = await enter(br, z.legs, cfg, { clock: () => clock, sleep: sleepFn, stepSec: 20, say: () => {} });
      assert(res.fills.some(x => x.filled > 0), "nothing filled: test would be vacuous");
      assert.strictEqual(res.trim.length, 0, "unbounded tail: " + JSON.stringify(res.trim));
      assert(br.log.every(r => r[0] !== "place" || r[5] > 0));
      for (const c of [true, false]) { const lo = res.fills.filter(x => x.c === c && x.side > 0).reduce((a, x) => a + x.filled, 0), so = res.fills.filter(x => x.c === c && x.side < 0).reduce((a, x) => a + x.filled, 0); assert(so <= lo, "shorts>longs"); }
      const sells = [...br.orders.values()].filter(o => o.side === "sell"), buys = [...br.orders.values()].filter(o => o.side === "buy");
      for (const o of [...sells, ...buys]) { const q = br.quote(o.symbol), mk = q.mark; if (o.side === "buy") assert(o.price <= mk * 1.02 + 0.5, "buy beyond slippage"); else assert(o.price >= mk * 0.98 - 0.5, "sell beyond slippage"); }
    });
  }
  await t("kill switch stops entry and cancels", async () => {
    fs.mkdirSync("state", { recursive: true }); fs.writeFileSync(cfg.safety.killSwitchFile, "x"); const br = new Mock(chain, { fillRate: 1 });
    try { const res = await enter(br, z.legs, cfg, { say: () => {}, isKilled: () => fs.existsSync(cfg.safety.killSwitchFile) }); assert(res.orders === 0); } finally { fs.unlinkSync(cfg.safety.killSwitchFile); }
  });
  console.log(ok + " tests passed");
})().catch(e => { console.error("FAIL", e.message); process.exit(1); });
