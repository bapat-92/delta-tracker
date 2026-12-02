// Cloudflare Worker: serves the page, checks the passphrase, forwards to the Trader Durable Object, and ticks it every minute (cron).
// Secrets (set in the Cloudflare dashboard, never in files): APP_PASSPHRASE, DELTA_API_KEY, DELTA_API_SECRET.
export { Trader } from "./trader.js";
const enc = new TextEncoder();
async function same(a, b) { const [x, y] = await Promise.all([crypto.subtle.digest("SHA-256", enc.encode(a)), crypto.subtle.digest("SHA-256", enc.encode(b))]); const u = new Uint8Array(x), v = new Uint8Array(y); let d = 0; for (let i = 0; i < u.length; i++) d |= u[i] ^ v[i]; return d === 0; }
const stub = env => env.TRADER.get(env.TRADER.idFromName("main"));
export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (!u.pathname.startsWith("/api/")) return env.ASSETS.fetch(req);
    if (!env.APP_PASSPHRASE) return new Response(JSON.stringify({ error: "secret APP_PASSPHRASE is not set" }), { status: 503 });
    const auth = req.headers.get("Authorization") || "", given = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    if (!(await same(given, env.APP_PASSPHRASE))) { await new Promise(r => setTimeout(r, 400)); return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 }); }
    const path = u.pathname.slice(4);
    if (path === "/tick") return new Response(JSON.stringify({ error: "not found" }), { status: 404 });   // ticking is cron-only
    return stub(env).fetch(new Request("https://do" + path, { method: req.method, body: req.method === "POST" ? await req.text() : undefined }));
  },
  async scheduled(ev, env) { await stub(env).fetch(new Request("https://do/tick", { method: "POST", body: "{}" })); },
};
