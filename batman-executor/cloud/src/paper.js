// Paper broker whose orders can be saved between Worker runs (the Durable Object stores `orders`).
export class Paper {
  constructor(chain, saved) { this.chain = chain; this.orders = saved || {}; this.n = Object.keys(this.orders).length; }
  quote(sym) { return [...this.chain.calls, ...this.chain.puts].find(x => x.symbol === sym); }
  async place(o) { const id = "P" + (++this.n) + "-" + Date.now().toString(36); this.orders[id] = Object.assign({ id, filled: 0, status: "open" }, o); return { id }; }
  async cancel(id) { const o = this.orders[id]; if (o && o.status === "open") o.status = "cancelled"; return {}; }
  async order(id) {
    const o = this.orders[id], q = this.quote(o.symbol);
    if (o.status === "open" && q && (o.side === "buy" ? o.price >= q.ask : o.price <= q.bid)) { o.filled = o.size; o.status = "filled"; }
    return { id, status: o.status, filled: o.filled, size: o.size };
  }
}
