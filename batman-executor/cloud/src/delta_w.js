// Delta India client for Cloudflare Workers (WebCrypto instead of node:crypto). Keys come only from Worker secrets (env.DELTA_API_KEY / DELTA_API_SECRET).
// UNTESTED against the live API: check endpoint and field names on the first paper run.
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
export class Delta {
  constructor(cfg, env) { this.base = cfg.delta.baseUrl; this.und = cfg.delta.underlying; this.key = env.DELTA_API_KEY || ""; this.secret = env.DELTA_API_SECRET || ""; }
  get hasKeys() { return !!(this.key && this.secret); }
  async pub(path, q = {}) {
    const qs = Object.keys(q).length ? "?" + new URLSearchParams(q) : "";
    const r = await fetch(this.base + path + qs, { headers: { "User-Agent": "batman-executor", Accept: "application/json" } });
    if (!r.ok) throw new Error(`GET ${path} -> ${r.status}`); return r.json();
  }
  async signed(method, path, q = {}, body = null) {
    if (!this.hasKeys) throw new Error("no API keys set as Worker secrets");
    const qs = Object.keys(q).length ? "?" + new URLSearchParams(q) : "", payload = body ? JSON.stringify(body) : "", ts = String(Math.floor(Date.now() / 1000));
    const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(this.secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const sig = hex(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(method + ts + path + qs + payload)));
    const r = await fetch(this.base + path + qs, { method, body: payload || undefined, headers: { "api-key": this.key, timestamp: ts, signature: sig, "User-Agent": "batman-executor", "Content-Type": "application/json", Accept: "application/json" } });
    const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(`${method} ${path} -> ${r.status} ${JSON.stringify(j).slice(0, 200)}`); return j;
  }
  async chain(code) {
    const j = await this.pub("/v2/tickers", { contract_types: "call_options,put_options", underlying_asset_symbols: this.und });
    const calls = [], puts = []; let spot = null;
    for (const t of j.result || []) {
      if (!t.symbol || !t.symbol.endsWith("-" + code)) continue;
      const q = t.quotes || {}, o = { strike: Number(t.strike_price), bid: Number(q.best_bid) || 0, ask: Number(q.best_ask) || 0, mark: Number(t.mark_price) || 0, delta: null, symbol: t.symbol, productId: t.product_id, tick: Number(t.tick_size) || null };
      spot = Number(t.spot_price) || spot; (t.contract_type === "call_options" ? calls : puts).push(o);
    }
    calls.sort((a, b) => a.strike - b.strike); puts.sort((a, b) => a.strike - b.strike); return { calls, puts, spot };
  }
  async btcCloseAt(tSec) {                                   // BTC close of the 5-minute candle that ended at or before tSec
    const j = await this.pub("/v2/history/candles", { resolution: "5m", symbol: "BTCUSD", start: String(tSec - 900), end: String(tSec) });
    const c = (j.result || []).sort((a, b) => a.time - b.time); return c.length ? Number(c[c.length - 1].close) : null;
  }
  async equity() { const j = await this.signed("GET", "/v2/wallet/balances"); const b = (j.result || []).find(x => /USD/.test(x.asset_symbol)); return b ? Number(b.balance) : null; }
  async place(o) { return (await this.signed("POST", "/v2/orders", {}, { product_id: o.productId, product_symbol: o.symbol, size: o.size, side: o.side, limit_price: String(o.price), order_type: "limit_order", time_in_force: "gtc", client_order_id: o.clientId })).result; }
  async cancel(id, productId) { return (await this.signed("DELETE", "/v2/orders", {}, { id, product_id: productId })).result; }
  async order(id) { const r = (await this.signed("GET", "/v2/orders/" + id)).result; const size = Number(r.size), left = Number(r.unfilled_size ?? 0); return { id, status: r.state === "closed" && left === 0 ? "filled" : r.state === "cancelled" ? "cancelled" : "open", filled: size - left, size }; }
}
