# TailRadar — Long-tail scout agent for Solana

**Hackathon:** [Long Tail: CoinGecko API Hackathon on Solana](https://superteam.fun/earn/listing/long-tail-trading-and-financial-markets-with-coingecko-data/) (Superteam Earn)
**Track:** AI Agents — "Long Tail: AI Agents with CoinGecko Data"
**Deadline:** 15 Dec 2026 23:59 UTC (16 Dec 2026 06:59 WIB) · **Results:** 22 Dec 2026
**Status:** v1 working end-to-end (built 4–5 Dec 2026). Submitted to Superteam Earn on 9 Dec 2026.

## What it is

Long-tail Solana tokens are noise: thousands of low-cap coins, no signal about
which ones are real. **TailRadar is an autonomous scout agent that finds the
signal.** It runs an observe → verify → score → alert loop:

1. **Observe** — pulls CoinGecko data for Solana-ecosystem tokens: markets
   (price, 24h volume, market cap), trending, newly listed.
2. **Verify on-chain** — for each candidate, checks the token on Solana via
   public RPC: mint account exists, token supply, holder concentration,
   mint/freeze authority. Marks it `verified` / `unverified` / `suspicious`.
3. **Score + explain** — transparent 0–100 score (volume spike, market-cap
   band, liquidity, holder spread, freshness) with a plain-language reason
   for every component. No black box: every number cites its source and
   timestamp.
4. **Alert** — a ranked "long-tail radar" plus a personal watchlist, saved
   after a wallet sign-in (sign-only — no transaction, no SOL spent).

The judging lens for the AI Agents track is **"reliable + grounded"** — every
claim TailRadar makes is grounded in live CoinGecko data plus on-chain
verification, and every number is sourced and timestamped.

## Screenshots

> Screenshots are captured from the live build (real scan data, 5 Dec 2026, Analyst tier — scan-20261204-1822). Regenerate them with `scripts/capture-screenshots.mjs` (see that file's header).

![Radar — ranked long-tail tokens with transparent scores](screenshots/radar.png)
![Token detail — score breakdown with sources, and on-chain verification](screenshots/detail.png)
![Watchlist — starred tokens, wallet sign-in (sign-only)](screenshots/watchlist.png)

## Quick start

**Prerequisites:** Node 18+ (global `fetch`). No dependencies, no build step,
no install.

```bash
# 1. Run the agent (fetches CoinGecko + Solana, writes public/radar.json)
node agent/run-scan.mjs

# 2. Serve the static site
cd public && python3 -m http.server 8000
# open http://localhost:8000
```

First run takes ~4 minutes on the keyless CoinGecko tier (~5 calls/min,
shared). With a free Demo/Analyst key in `.env` the CoinGecko side takes
~40 seconds; the full scan is Solana-RPC-bound and took ~2 minutes on
5 Dec 2026 (60 RPC calls + retries).

**Optional — faster scans + on-chain endpoints:** copy `.env.example` to
`.env` and set `CG_API_KEY` to a free CoinGecko Demo API key (free signup,
no card) or the free hackathon Analyst key. The key lives in the runner
only — it is never sent to the browser and never committed.

```bash
cp .env.example .env   # then edit .env
```

See `.env.example` for all variables (`CG_API_KEY`, `SOLANA_RPC_URL`,
`SCAN_PAGES`, `SCAN_MAX_TOKENS`).

## How CoinGecko API is used

CoinGecko data is the **core** of TailRadar — every score input comes from
the CoinGecko API:

| Endpoint | Used for |
|---|---|
| `GET /coins/markets?category=solana-ecosystem` (pages 1–3, 250/page) | Candidate universe: price, 24h volume, market cap, 24h change |
| `GET /search/trending` | Freshness component (trending coins get +8) |
| `GET /coins/{id}` (per candidate) | Solana mint address (`platforms.solana`) + token detail |
| `GET /coins/list/new` | **Analyst-only** — used when an Analyst (Pro) key is present (verified 5 Dec 2026: POIS earned the +3 as newly listed); skipped on the Demo tier, where the +3 scores 0 with a reason (see Limitations) |

**Rate-limit discipline (Demo tier):** ≤30 calls/min conservative,
10,000 calls/month budget. One scan uses ~19 calls (3 markets pages +
1 trending + ~15 coin details). Responses are cached (markets/trending
600s, coin detail 3600s), IDs are batched per call, and 429s are honored
(`Retry-After`, retry once, never a retry storm). The shipped app keeps
working on the Demo tier after the hackathon Analyst key expires
(31 Dec 2026) — the Analyst key is a speed boost, not a dependency.

Data shown in the app is attributed wherever it appears: **"Powered by
CoinGecko"** (header + footer, linked to https://www.coingecko.com/).

## How Solana is used

Solana use is **meaningful, not decorative** — every candidate is verified
on-chain before it can rank as `verified`:

- `getAccountInfo` (mint account, base64) — parses the 82-byte Mint layout:
  mint authority, supply, decimals, freeze authority. A mint that does
  not exist means the token is not a real Solana token.
- `getTokenSupply` — cross-checks the on-chain supply against the market
  data.
- `getTokenLargestAccounts` — top-10 holder share feeds the holder-spread
  score (concentrated holdings score low; a top-10 share above 50% plus
  active mint + freeze authority flags the token `suspicious`).

All Solana calls are **read-only** against the public RPC
(`https://api.mainnet-beta.solana.com`, overridable via `SOLANA_RPC_URL`).
The optional wallet step uses `window.solana.signMessage` (Phantom/Solflare)
to prove ownership of a watchlist — **sign-only, no transaction, no SOL
spent, no network call from the browser**.

**Why the browser never calls an API:** the CoinGecko Demo-key header fails
CORS preflight, and the Solana public RPC returns 403 "Access forbidden"
whenever an `Origin` header is present (both verified live, 4 Dec 2026).
So the Node agent runner does **all** fetching server-side and writes
`public/radar.json`; the static site renders that snapshot. The only
network request the page makes is `fetch('radar.json')`.

## Scoring (transparent, 0–100)

| Component | Weight | What it measures |
|---|---|---|
| Volume spike | 25 | 24h volume ÷ market cap — real activity vs. size |
| Market-cap band | 20 | Long-tail sweet spot $1M–$50M scores highest; dust and mega-caps score low |
| Liquidity | 20 | Absolute 24h volume — can you actually trade it |
| Holder spread | 20 | Top-10 holder share — concentrated holdings score low |
| Freshness | 15 | Trending (+8), 24h momentum (+4), newly listed (+3, Analyst-only) |

Every component row in the token detail shows its points, value, a
plain-language reason, its source endpoint, and a timestamp. Stablecoins
and wrapped/staked assets are excluded from the radar by design.

## Architecture

```
agent/run-scan.mjs          Node, no deps — the "agent"
  ├─ CoinGecko (markets + trending + coin detail, throttled + cached)
  ├─ Solana RPC (read-only verification per candidate)
  ├─ scoring (transparent, sourced, timestamped)
  └─ writes public/radar.json + agent/last-scan.log

public/                     static site, zero build step
  ├─ index.html / app.js / style.css   (renders radar.json only)
  └─ radar.json             (generated snapshot; replace by re-running the agent)
```

No server, no database, no paid APIs, no mainnet transactions. The site
works offline after load (except token icons, which come from CoinGecko
CDN URLs already in the data).

## Known limitations (honest)

- **Holder spread is neutral (10/20) on the public RPC right now.** The
  shared `api.mainnet-beta.solana.com` endpoint persistently rate-limits
  `getTokenLargestAccounts` (429, still limited after a 60s wait) — a
  per-IP quota window, not a bug in TailRadar. In the 5 Dec scan the call
  also failed at the network level (`fetch failed`) on 5 of the 15 tokens
  (the other 10 hit HTTP 429); other
  free endpoints were checked the same day and are no better
  (solana.publicnode.com: rate-limited; rpc.ankr.com: key-gated; no
  CoinGecko holders endpoint exists — the onchain holders path 404s).
  Each token's breakdown says so explicitly instead of assuming the
  holdings are safe. A dedicated free RPC key would fix it; the runner
  retries once and degrades gracefully.
- **Freshness is partial on the Demo tier.** `/coins/list/new` is an
  Analyst-only endpoint, so the newly-listed +3 scores 0 on Demo tier.
  With the free hackathon Analyst key the check runs — verified 5 Dec
  2026 (scan-20261204-1822): POIS earned the +3 as newly listed.
  Documented in `scan_notes` on every run.
- **Snapshot model.** The site renders the latest `radar.json`; it does
  not live-poll. Re-run the agent for a fresh scan (a free Cloudflare
  Worker proxy for live browser refresh is a stretch goal, not v1).

## Costs

**$0.** CoinGecko keyless/Demo tier + free hackathon Analyst key (no card).
Solana public RPC read-only. Static hosting free tier. No mainnet
transactions. No paid tools.

## Project structure

```
tailradar/
├── agent/
│   ├── run-scan.mjs        # the scout agent (Node, no deps)
│   ├── last-scan.log       # human-readable summary of the latest scan
│   └── .cache/             # API response cache (git-ignored)
├── public/
│   ├── index.html          # radar UI
│   ├── app.js              # rendering, sorting, watchlist, wallet sign
│   ├── style.css
│   └── radar.json          # generated by the agent (do not hand-edit)
├── screenshots/            # regenerated 5 Dec 2026 (scripts/capture-screenshots.mjs)
├── scripts/
│   └── capture-screenshots.mjs  # zero-dep CDP screenshot capture
├── hello-coingecko.mjs     # keyless API smoke test
├── .env.example            # documented variables, no real keys
└── README.md
```

## Built during the event

TailRadar was built 4–15 Dec 2026 for the Long Tail hackathon (build window
1–15 Dec). Data sources: CoinGecko API + Solana public RPC.

*Price data by [CoinGecko](https://www.coingecko.com/). On-chain data via
Solana public RPC.*
