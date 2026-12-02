# Batman Executor on Cloudflare

A Worker + one Durable Object + this page. Cron ticks every minute. Paper by default; live needs the page's LIVE switch **and** the API-key secrets.

## Deploy (Cloudflare only)
1. Put this whole `batman-executor` folder in a new GitHub repo (the repo contains no keys). In Cloudflare: Workers & Pages → Create → Connect to Git → pick the repo. Root directory: `cloud`. Build command: none. Deploy command: `npx wrangler deploy`. (Or from a terminal in `cloud/`: `npx wrangler deploy`.)
2. Worker → Settings → Variables and Secrets → add **secrets**: `APP_PASSPHRASE` (your page password). Add `DELTA_API_KEY` and `DELTA_API_SECRET` only when you are ready for live (trade permission only, no withdrawal, IP whitelist if Delta allows).
3. Open the Worker URL, enter the passphrase, press **Compute plan**. Check it against the tracker's order list.
4. Press **Arm auto-entry** (paper). The Worker then enters at 00:00 UTC every day on paper and runs layers. Watch the Log for a week.
5. Live: **Switch to LIVE…**, type LIVE, then arm auto-entry. **Kill switch** cancels resting orders and turns auto-entry off.

## What runs
Same rules as the CLI (`../README.md`): 00:00 UTC entry, hold to expiry, worst case ≤ 40% of capital, wings, layers 00:00–04:00 UTC after the entry (15-min scan), limit orders only (re-priced every minute, never beyond mark ±2%), shorts only up to filled longs, alert when open loss reaches 60% of the assumed liquidation loss (log + page only).

## Limits
- Cron granularity is 1 minute, so limit prices are re-priced once a minute (the CLI does it every 20 s).
- Delta API calls are untested (the build sandbox cannot reach Delta): the first paper runs only read public prices; the signed order/wallet code is first used when you switch to LIVE. Test with a tiny size first (set paper capital low is for paper only; for live the size comes from your wallet balance, so fund a small test account first).
- `useWalletBalance` makes live size follow your wallet balance. The hard lot cap (config `maxLotsPerLegHardCap`) still applies.
