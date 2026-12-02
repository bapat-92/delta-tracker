// Paper broker for dry runs and tests: same interface as the live one. Fills a limit order when its price is at or beyond the
// simulated touch. `fillRate` (0-1) = share of the remaining size that fills per poll once the price is marketable.
class Mock {
  constructor(chain, opts = {}) { this.chain = chain; this.orders = new Map(); this.n = 0; this.fillRate = opts.fillRate ?? 1; this.depth = opts.depth ?? Infinity; this.log = []; this.live = false; }
  quote(sym) { const o = [...this.chain.calls, ...this.chain.puts].find(x => x.symbol === sym); return o; }
  async place(o) { const id = "M" + (++this.n); this.orders.set(id, Object.assign({ id, filled: 0, status: "open" }, o)); this.log.push(["place", id, o.symbol, o.side, o.size, o.price]); return { id }; }
  async cancel(id) { const o = this.orders.get(id); if (o && o.status === "open") o.status = "cancelled"; this.log.push(["cancel", id]); return {}; }
  async order(id) {
    const o = this.orders.get(id), q = this.quote(o.symbol);
    if (o.status === "open" && q) {
      const marketable = o.side === "buy" ? o.price >= q.ask : o.price <= q.bid;
      if (marketable) { const take = Math.min(o.size - o.filled, Math.max(1, Math.ceil((o.size - o.filled) * this.fillRate)), this.depth); o.filled += take; o.avg = o.price; if (o.filled >= o.size) o.status = "filled"; }
    }
    return { id, status: o.status, filled: o.filled, size: o.size, avg: o.avg };
  }
}
module.exports = { Mock };
