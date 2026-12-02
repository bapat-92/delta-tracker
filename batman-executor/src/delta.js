// Delta Exchange India client. Keys come ONLY from environment variables DELTA_API_KEY / DELTA_API_SECRET.
// Public calls (option chain, prices) need no key. UNTESTED against the live API (not reachable from the build sandbox):
// check endpoint/field names against https://docs.delta.exchange on the first dry run.
const crypto = require("crypto");
class Delta {
  constructor(cfg, env = process.env, fetchFn = globalThis.fetch) {
    this.base = cfg.delta.baseUrl; this.und = cfg.delta.underlying; this.f = fetchFn; this.key = env.DELTA_API_KEY || ""; this.secret = env.DELTA_API_SECRET || "";
  }
  get hasKeys() { return !!(this.key && this.secret); }
  async pub(path, q = {}) {
    const qs = Object.keys(q).length ? "?" + new URLSearchParams(q) : "";
    const r = await this.f(this.base + path + qs, { headers: { "User-Agent": "batman-executor", Accept: "application/json" } });
    if (!r.ok) throw new Error(`GET ${path} -> ${r.status}`); return r.json();
  }
  async signed(method, path, q = {}, body = null) {
    if (!this.hasKeys) throw new Error("no API keys in environment");
    const qs = Object.keys(q).length ? "?" + new URLSearchParams(q) : "", payload = body ? JSON.stringify(body) : "", ts = String(Math.floor(Date.now() / 1000));
    const sig = crypto.createHmac("sha256", this.secret).update(method + ts + path + qs + payload).digest("hex");
    const r = await this.f(this.base + path + qs, { method, body: payload || undefined,
      headers: { "api-key": this.key, timestamp: ts, signature: sig, "User-Agent": "batman-executor", "Content-Type": "application/json", Accept: "application/json" } });
    const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(`${method} ${path} -> ${r.status} ${JSON.stringify(j).slice(0, 200)}`); return j;
  }
  // chain for one expiry code DDMMYY (e.g. "021026"). Prices are public.
  async chain(code) {
    const j = await this.pub("/v2/tickers", { contract_types: "call_options,put_options", underlying_asset_symbols: this.und });
    const calls = [], puts = []; let spot = null;
    for (const t of j.result || []) {
      if (!t.symbol || !t.symbol.endsWith("-" + code)) continue;
      const q = t.quotes || {}, o = { strike: Number(t.strike_price), bid: Number(q.best_bid) || 0, ask: Number(q.best_ask) || 0, mark: Number(t.mark_price) || 0,
        delta: null, symbol: t.symbol, productId: t.product_id, tick: Number(t.tick_size) || null };
      spot = Number(t.spot_price) || spot; (t.contract_type === "call_options" ? calls : puts).push(o);
    }
    calls.sort((a, b) => a.strike - b.strike); puts.sort((a, b) => a.strike - b.strike); return { calls, puts, spot };
  }
  async equity() { const j = await this.signed("GET", "/v2/wallet/balances"); const b = (j.result || []).find(x => /USD/.test(x.asset_symbol)); return b ? Number(b.balance) : null; }
  async place(o) {                                     // o: {productId, symbol, side:"buy"|"sell", size, price, clientId}
    return (await this.signed("POST", "/v2/orders", {}, { product_id: o.productId, product_symbol: o.symbol, size: o.size, side: o.side, limit_price: String(o.price),
      order_type: "limit_order", time_in_force: "gtc", client_order_id: o.clientId })).result;
  }
  async cancel(id, productId) { return (await this.signed("DELETE", "/v2/orders", {}, { id, product_id: productId })).result; }
  async order(id) { return (await this.signed("GET", "/v2/orders/" + id)).result; }
}
module.exports = { Delta };
