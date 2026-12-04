// TailRadar — agent runner (Node 24, ZERO dependencies).
// Observe (CoinGecko) -> Verify (Solana RPC, read-only) -> Score -> Write public/radar.json
// Run: node agent/run-scan.mjs   (from the tailradar/ directory)
// Free tier only. No mainnet tx, no SOL spent. Keys only in .env (never committed).
// Allowed network hosts: api.coingecko.com / pro-api.coingecko.com + the Solana RPC URL from env. Nothing else.

import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url));          // agent/
const TAILRADAR = dirname(ROOT);                               // tailradar/
const CACHE_DIR = join(ROOT, '.cache');
const OUT_JSON = join(TAILRADAR, 'public', 'radar.json');
const LOG_FILE = join(ROOT, 'last-scan.log');

// ---------------------------------------------------------------- env
function loadEnv() {
  const env = {};
  const path = join(TAILRADAR, '.env');
  if (!existsSync(path)) return env;
  for (const raw of readFileSync(path, 'utf8').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    let v = line.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    env[line.slice(0, eq).trim()] = v;
  }
  return env;
}

const env = loadEnv();
const CG_API_KEY = (env.CG_API_KEY || '').trim();
const SOLANA_RPC_URL = (env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com').trim();
const SCAN_PAGES = Math.max(1, parseInt(env.SCAN_PAGES || '3', 10) || 3);
const SCAN_MAX_TOKENS = Math.max(1, parseInt(env.SCAN_MAX_TOKENS || '15', 10) || 15);

const HAS_KEY = CG_API_KEY.length > 0;
const LOOKS_PRO = HAS_KEY && CG_API_KEY.startsWith('CG-');
// Pro keys (incl. the free hackathon Analyst key) use the Pro host + header.
// Demo keys use the Demo host + header. Keyless uses the Demo host, no header.
const CG_BASE = LOOKS_PRO ? 'https://pro-api.coingecko.com/api/v3' : 'https://api.coingecko.com/api/v3';
const CG_KEY_HEADER = LOOKS_PRO ? 'x-cg-pro-api-key' : 'x-cg-demo-api-key';
const TIER = LOOKS_PRO ? 'analyst-pro' : (HAS_KEY ? 'demo-key' : 'keyless-demo');
// Throttle between CoinGecko calls: keyless ~5/min shared -> 12s; key set -> 2s (conservative 30/min).
const CG_DELAY_MS = HAS_KEY ? 2000 : 12000;
const RPC_DELAY_MS = 300;
const CG_TTL_MS = 600_000;        // markets + trending cache
const DETAIL_TTL_MS = 3_600_000;  // /coins/{id} cache

// ---------------------------------------------------------------- util
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();
const wibIso = () => {
  const d = new Date(Date.now() + 7 * 3600_000);
  return d.toISOString().replace('Z', '+07:00');
};
function logLine(s) { console.log(s); }
const scanStart = Date.now();
const scanId = 'scan-' + new Date().toISOString().slice(0, 13).replace('T', '-').replace(/[-:]/g, '').slice(0, 8) + '-' +
  new Date().toISOString().slice(11, 16).replace(':', '');

// ---------------------------------------------------------------- cache
mkdirSync(CACHE_DIR, { recursive: true });
function cacheKey(name) { return join(CACHE_DIR, name.replace(/[^a-z0-9-]/gi, '_') + '.json'); }
function cacheGet(name, ttlMs) {
  try {
    const p = cacheKey(name);
    if (!existsSync(p)) return null;
    const { at, data } = JSON.parse(readFileSync(p, 'utf8'));
    if (Date.now() - at > ttlMs) return null;
    return data;
  } catch { return null; }
}
function cachePut(name, data) {
  try { writeFileSync(cacheKey(name), JSON.stringify({ at: Date.now(), data })); } catch {}
}

// ---------------------------------------------------------------- CoinGecko
const cgStats = { calls_used: 0, endpoints: new Set(), cache_hits: 0, rate_limited: 0 };
let lastCgCall = 0;

async function cgGet(path, { cacheName = null, ttlMs = CG_TTL_MS } = {}) {
  if (cacheName) {
    const hit = cacheGet(cacheName, ttlMs);
    if (hit !== null) { cgStats.cache_hits++; logLine(`  [cache] ${path}`); return { ok: true, data: hit, cached: true }; }
  }
  // throttle before the network call
  const wait = CG_DELAY_MS - (Date.now() - lastCgCall);
  if (wait > 0) await sleep(wait);
  lastCgCall = Date.now();
  const headers = { accept: 'application/json' };
  if (HAS_KEY) headers[CG_KEY_HEADER] = CG_API_KEY;
  const endpoint = path.split('?')[0];
  for (let attempt = 0; attempt < 2; attempt++) {
    cgStats.calls_used++;
    let res;
    try {
      res = await fetch(CG_BASE + path, { headers, signal: AbortSignal.timeout(30_000) });
    } catch (e) {
      logLine(`  [cg] ${path} network error: ${e.message} (attempt ${attempt + 1})`);
      if (attempt === 0) { await sleep(5000); continue; }
      return { ok: false, status: 0, error: e.message };
    }
    if (res.status === 429) {
      cgStats.rate_limited++;
      const retryAfter = parseInt(res.headers.get('retry-after') || '60', 10) || 60;
      logLine(`  [cg] 429 on ${path} — waiting ${retryAfter}s (Retry-After), retry once`);
      if (attempt === 0) { await sleep(Math.min(retryAfter, 120) * 1000); continue; }
      return { ok: false, status: 429, error: 'rate limited after retry' };
    }
    if (!res.ok) {
      const body = (await res.text()).slice(0, 200);
      logLine(`  [cg] ${path} -> HTTP ${res.status}: ${body}`);
      return { ok: false, status: res.status, error: body };
    }
    const data = await res.json();
    cgStats.endpoints.add(endpoint);
    if (cacheName) cachePut(cacheName, data);
    return { ok: true, data };
  }
  return { ok: false, status: 0, error: 'unreachable' };
}

// ---------------------------------------------------------------- Solana RPC
const rpcStats = { calls: 0 };
let lastRpcCall = 0;
let rpcId = 1;

async function rpc(method, params) {
  const wait = RPC_DELAY_MS - (Date.now() - lastRpcCall);
  if (wait > 0) await sleep(wait);
  lastRpcCall = Date.now();
  for (let attempt = 0; attempt < 2; attempt++) {
    rpcStats.calls++;
    let res;
    try {
      res = await fetch(SOLANA_RPC_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: rpcId++, method, params }),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (e) {
      logLine(`  [rpc] ${method} network error: ${e.message} (attempt ${attempt + 1})`);
      if (attempt === 0) { await sleep(2000); continue; }
      return { ok: false, error: e.message };
    }
    if (!res.ok) {
      if (attempt === 0) { await sleep(2000); continue; }
      return { ok: false, error: `HTTP ${res.status}` };
    }
    const json = await res.json();
    if (json.error) {
      const msg = json.error.message || JSON.stringify(json.error);
      // Public RPC rate-limits getTokenLargestAccounts per-method (JSON-RPC 429
      // inside a 200). A 2s retry is not enough — wait 10s before the one retry.
      if (attempt === 0 && /429|too many requests/i.test(msg)) {
        logLine(`  [rpc] ${method} rate-limited (429) — waiting 10s, retry once`);
        await sleep(10_000);
        continue;
      }
      return { ok: false, error: msg };
    }
    return { ok: true, result: json.result };
  }
  return { ok: false, error: 'unreachable' };
}

// Parse an 82-byte SPL Token Mint account (base64):
// mintAuthorityOption u32 LE @0, mintAuthority 32B @4, supply u64 LE @36,
// decimals u8 @44, isInitialized u8 @45, freezeAuthorityOption u32 @46, freezeAuthority 32B @50
function parseMintAccount(b64) {
  const buf = Buffer.from(b64, 'base64');
  if (buf.length < 82) return null;
  const mintAuthOpt = buf.readUInt32LE(0);
  const mintAuth = buf.subarray(4, 36).toString('hex');
  const supply = buf.readBigUInt64LE(36);
  const decimals = buf.readUInt8(44);
  const isInitialized = buf.readUInt8(45);
  const freezeAuthOpt = buf.readUInt32LE(46);
  const freezeAuth = buf.subarray(50, 82).toString('hex');
  return {
    mintAuthority: mintAuthOpt === 1 ? mintAuth : null,
    mintAuthorityActive: mintAuthOpt === 1,
    supplyRaw: supply.toString(),
    decimals,
    isInitialized: isInitialized === 1,
    freezeAuthority: freezeAuthOpt === 1 ? freezeAuth : null,
    freezeAuthorityActive: freezeAuthOpt === 1,
  };
}

// ---------------------------------------------------------------- scoring (weights exactly per .team/board.md)
function scoreVolumeSpike(ratio) {
  let points, reason;
  if (ratio >= 0.5) { points = 25; reason = `Volume is ${ratio.toFixed(2)}x market cap in 24h — very heavy trading for its size.`; }
  else if (ratio >= 0.2) { points = Math.round(18 + ((ratio - 0.2) / 0.3) * 6); reason = `Volume is ${ratio.toFixed(2)}x market cap in 24h — strong trading activity.`; }
  else if (ratio >= 0.05) { points = Math.round(10 + ((ratio - 0.05) / 0.15) * 7); reason = `Volume is ${ratio.toFixed(2)}x market cap in 24h — moderate trading activity.`; }
  else { points = Math.round((ratio / 0.05) * 9); reason = `Volume is only ${ratio.toFixed(2)}x market cap in 24h — quiet trading.`; }
  return { points, reason };
}
function scoreMcapBand(mcap) {
  if (mcap >= 1_000_000 && mcap <= 50_000_000) return { points: 20, reason: `Market cap $${fmtMoney(mcap)} sits in the sweet spot ($1M–$50M) for long-tail upside.` };
  if ((mcap >= 500_000 && mcap < 1_000_000) || (mcap > 50_000_000 && mcap <= 150_000_000)) return { points: 14, reason: `Market cap $${fmtMoney(mcap)} is at the edge of the target band ($500k–$1M or $50M–$150M).` };
  if (mcap >= 100_000 && mcap < 500_000) return { points: 8, reason: `Market cap $${fmtMoney(mcap)} is very small ($100k–$500k) — high risk, high upside.` };
  return { points: 3, reason: `Market cap $${fmtMoney(mcap)} is outside the target band.` };
}
function scoreLiquidity(vol) {
  if (vol >= 5_000_000) return { points: 20, reason: `24h volume $${fmtMoney(vol)} — deep liquidity, easy to enter and exit.` };
  if (vol >= 1_000_000) return { points: 15, reason: `24h volume $${fmtMoney(vol)} — good liquidity.` };
  if (vol >= 200_000) return { points: 10, reason: `24h volume $${fmtMoney(vol)} — workable liquidity.` };
  if (vol >= 50_000) return { points: 5, reason: `24h volume $${fmtMoney(vol)} — thin liquidity, expect slippage.` };
  return { points: 0, reason: `24h volume $${fmtMoney(vol)} — very thin liquidity.` };
}
function scoreHolderSpread(top10) {
  if (top10 === null || top10 === undefined) return { points: 10, reason: 'Top-10 holder share could not be verified on-chain, so this is scored neutral (10/20) rather than assumed safe.' };
  const pct = (top10 * 100).toFixed(1);
  if (top10 < 0.20) return { points: 20, reason: `Top 10 holders own only ${pct}% of supply — well spread.` };
  if (top10 <= 0.35) return { points: 15, reason: `Top 10 holders own ${pct}% of supply — reasonably spread.` };
  if (top10 <= 0.50) return { points: 10, reason: `Top 10 holders own ${pct}% of supply — fairly concentrated.` };
  return { points: 3, reason: `Top 10 holders own ${pct}% of supply — very concentrated, a few wallets can move the price.` };
}
function scoreFreshness({ trending, change24h, newlyListed }) {
  let points = 0;
  const parts = [];
  if (trending) { points += 8; parts.push('trending on CoinGecko right now (+8)'); }
  if (change24h > 5) { points += 4; parts.push(`up ${change24h.toFixed(1)}% in 24h (+4)`); }
  if (newlyListed) { points += 3; parts.push('newly listed on CoinGecko (+3)'); }
  else if (LOOKS_PRO) { parts.push('not newly listed (+0)'); }
  else { parts.push('newly-listed check unavailable on Demo tier (+0) — /coins/list/new is Analyst-only'); }
  return { points: Math.min(points, 15), reason: parts.join('; ') + '.' };
}
function fmtMoney(n) {
  if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'k';
  return String(Math.round(n));
}

// ---------------------------------------------------------------- stablecoin / wrapped exclusion
const EXCLUDE_IDS = new Set([
  'tether', 'usd-coin', 'dai', 'usds', 'ethena-usde', 'binance-usd', 'true-usd',
  'frax', 'paypal-usd', 'first-digital-usd', 'pax-dollar', 'gemini-dollar',
  'wrapped-bitcoin', 'wrapped-ethereum', 'wrapped-solana', 'wrapped-steth',
  'lido-staked-sol', 'jito-staked-sol', 'marinade-staked-sol', 'msol', 'jitosol',
  'staked-ether', 'rocket-pool-eth', 'coinbase-wrapped-staked-eth',
]);
const EXCLUDE_SYMBOLS = new Set([
  'usdt', 'usdc', 'usds', 'dai', 'usde', 'busd', 'tusd', 'frax', 'pyusd', 'fdusd',
  'wbtc', 'weth', 'wsol', 'stsol', 'jitosol', 'msol', 'steth', 'wsteth', 'reth', 'cbeth',
]);
function isStableOrWrapped(c) {
  const id = (c.id || '').toLowerCase();
  const sym = (c.symbol || '').toLowerCase();
  const name = (c.name || '').toLowerCase();
  if (EXCLUDE_IDS.has(id) || EXCLUDE_SYMBOLS.has(sym)) return true;
  const price = c.current_price ?? 0;
  const pegged = Math.abs(price - 1) < 0.02;
  const pegWord = /(usd|stable|wrapped|staked)/.test(name) || /(usd|stable|wrapped|staked)/.test(sym);
  return pegged && pegWord;
}

// ---------------------------------------------------------------- main
async function main() {
  console.log(`TailRadar scan ${scanId} — ${nowIso()} UTC / ${wibIso()} WIB`);
  console.log(`CoinGecko tier: ${TIER} (host: ${CG_BASE})`);
  console.log(`Solana RPC: ${SOLANA_RPC_URL}`);
  console.log(`Pages: ${SCAN_PAGES}, max tokens: ${SCAN_MAX_TOKENS}, CG delay: ${CG_DELAY_MS / 1000}s, cache TTL: ${CG_TTL_MS / 1000}s`);
  const notes = [];

  if (LOOKS_PRO) notes.push('CoinGecko Analyst (Pro) key in use — host pro-api.coingecko.com, 500k calls/mo, 500 RPM; /coins/list/new available for the freshness check.');
  else notes.push('Freshness is partial on Demo tier: /coins/list/new is Analyst-only, so the newly-listed +3 is scored 0 with a reason on every token.');

  // 1) markets pages
  let markets = [];
  for (let page = 1; page <= SCAN_PAGES; page++) {
    const path = `/coins/markets?vs_currency=usd&category=solana-ecosystem&order=market_cap_desc&per_page=250&page=${page}&sparkline=false`;
    logLine(`[cg] markets page ${page}/${SCAN_PAGES} ...`);
    const r = await cgGet(path, { cacheName: `markets-p${page}` });
    if (!r.ok) {
      notes.push(`CoinGecko /coins/markets page ${page} failed (${r.status || ''} ${r.error || ''}) — scan continued without it.`);
      continue;
    }
    if (Array.isArray(r.data)) markets = markets.concat(r.data);
  }
  if (markets.length === 0) {
    console.error('FATAL: zero markets data from CoinGecko — cannot scan.');
    process.exit(1);
  }
  logLine(`[cg] markets rows received: ${markets.length}`);

  // 2) trending
  let trendingIds = new Set();
  const tr = await cgGet('/search/trending', { cacheName: 'trending' });
  if (tr.ok && tr.data && Array.isArray(tr.data.coins)) {
    for (const c of tr.data.coins) if (c?.item?.id) trendingIds.add(c.item.id);
    logLine(`[cg] trending coins: ${trendingIds.size}`);
  } else {
    notes.push(`CoinGecko /search/trending failed (${tr.status || ''} ${tr.error || ''}) — freshness trending bonus scored 0.`);
  }

  // 2b) newly-listed (Analyst-only endpoint) — feeds the freshness +3
  let newlyListedIds = new Set();
  if (LOOKS_PRO) {
    const nl = await cgGet('/coins/list/new', { cacheName: 'list-new', ttlMs: DETAIL_TTL_MS });
    if (nl.ok && Array.isArray(nl.data)) {
      for (const c of nl.data) if (c?.id) newlyListedIds.add(c.id);
      logLine(`[cg] newly-listed coins: ${newlyListedIds.size}`);
    } else {
      notes.push(`CoinGecko /coins/list/new failed (${nl.status || ''} ${nl.error || ''}) — newly-listed +3 scored 0 for this scan.`);
    }
  }

  // 3) candidate selection
  const excluded = { stable: 0, mcap: 0, volume: 0 };
  const candidates = [];
  for (const c of markets) {
    if (isStableOrWrapped(c)) { excluded.stable++; continue; }
    const mcap = c.market_cap ?? 0;
    const vol = c.total_volume ?? 0;
    if (mcap < 100_000 || mcap > 150_000_000) { excluded.mcap++; continue; }
    if (vol < 20_000) { excluded.volume++; continue; }
    const ratio = mcap > 0 ? vol / mcap : 0;
    candidates.push({ ...c, volume_mcap_ratio: ratio });
  }
  candidates.sort((a, b) => b.volume_mcap_ratio - a.volume_mcap_ratio);
  const picked = candidates.slice(0, SCAN_MAX_TOKENS);
  logLine(`[select] ${candidates.length} candidates after filters (excluded: ${excluded.stable} stable/wrapped, ${excluded.mcap} outside mcap band, ${excluded.volume} volume < $20k) — taking top ${picked.length} by volume/mcap ratio`);
  notes.push(`Candidate filter: mcap $100k–$150M, 24h volume ≥$20k, stablecoins/wrapped excluded (${excluded.stable} removed); ranked by volume/mcap ratio, top ${picked.length} scanned.`);

  // 4) per-token: mint resolution + RPC verification + scoring
  const tokens = [];
  let nVerified = 0, nSuspicious = 0, nUnverified = 0, nNotSolana = 0;
  for (const [i, c] of picked.entries()) {
    const at = nowIso();
    logLine(`[${i + 1}/${picked.length}] ${c.symbol?.toUpperCase()} (${c.id}) — mcap $${fmtMoney(c.market_cap ?? 0)}, vol $${fmtMoney(c.total_volume ?? 0)}, ratio ${(c.volume_mcap_ratio).toFixed(2)}`);
    const detail = await cgGet(`/coins/${c.id}?localization=false&tickers=false&market_data=false&community_data=false&developer_data=false`, { cacheName: `coin-${c.id}`, ttlMs: DETAIL_TTL_MS });
    let mint = null;
    let detailFailed = false;
    if (detail.ok && detail.data?.platforms) {
      mint = detail.data.platforms.solana || null;
    } else {
      detailFailed = true;
      notes.push(`Coin detail for ${c.id} failed (${detail.status || ''} ${detail.error || ''}) — mint unknown, token marked unverified.`);
    }

    const ratio = c.volume_mcap_ratio;
    const mcap = c.market_cap ?? 0;
    const vol = c.total_volume ?? 0;
    const change24h = c.price_change_percentage_24h ?? 0;
    const trending = trendingIds.has(c.id);

    const onchain = { mint_exists: false, supply: null, decimals: null, mint_authority: null, freeze_authority: null, top10_holder_share: null, checked_at: nowIso(), rpc_ok: false, flags: [] };
    let verdict;
    let top10 = null;

    if (!mint && !detailFailed) {
      // CoinGecko has no Solana platform for this coin.
      verdict = 'not-a-solana-token';
      nNotSolana++;
      onchain.flags.push('CoinGecko lists no Solana contract for this token — it may live on another chain or have no on-chain mint recorded.');
      logLine(`  -> not-a-solana-token (no platforms.solana)`);
    } else if (detailFailed) {
      verdict = 'unverified';
      nUnverified++;
      onchain.flags.push('Coin detail lookup failed, so the Solana mint address could not be resolved — nothing on-chain was checked.');
    } else {
      // RPC verification
      const acc = await rpc('getAccountInfo', [mint, { encoding: 'base64' }]);
      if (!acc.ok) {
        verdict = 'unverified';
        nUnverified++;
        onchain.flags.push(`Solana RPC getAccountInfo failed (${acc.error}) — mint could not be checked.`);
      } else if (!acc.result?.value) {
        verdict = 'suspicious';
        nSuspicious++;
        onchain.flags.push('Mint account does not exist on Solana mainnet — the address CoinGecko lists has no on-chain account.');
      } else {
        const parsed = parseMintAccount(acc.result.value.data?.[0] || '');
        if (!parsed) {
          verdict = 'unverified';
          nUnverified++;
          onchain.flags.push('Mint account data could not be parsed (unexpected size) — verification incomplete.');
        } else {
          onchain.mint_exists = true;
          onchain.rpc_ok = true;
          onchain.decimals = parsed.decimals;
          onchain.mint_authority = parsed.mintAuthorityActive ? 'active' : null;
          onchain.freeze_authority = parsed.freezeAuthorityActive ? 'active' : null;

          const sup = await rpc('getTokenSupply', [mint]);
          let supplyUi = null;
          if (sup.ok && sup.result?.value) {
            onchain.supply = sup.result.value.amount;
            supplyUi = sup.result.value.uiAmount;
          } else {
            onchain.flags.push(`Solana RPC getTokenSupply failed (${sup.error || 'no value'}) — supply shown from the mint account instead.`);
            onchain.supply = parsed.supplyRaw;
          }

          const largest = await rpc('getTokenLargestAccounts', [mint]);
          if (largest.ok && Array.isArray(largest.result?.value) && supplyUi) {
            const top = largest.result.value.reduce((s, a) => s + (a.uiAmount || 0), 0);
            top10 = top / supplyUi;
            onchain.top10_holder_share = Math.round(top10 * 10000) / 10000;
          } else {
            onchain.flags.push(`Top-10 holder share could not be read from the RPC (${largest.error || 'no value'}) — holder spread scored neutral (10/20) rather than assumed safe.`);
          }

          // plain-language flags
          if (parsed.mintAuthorityActive) onchain.flags.push('Mint authority still active — supply can increase; the team can mint more tokens.');
          if (parsed.freezeAuthorityActive) onchain.flags.push('Freeze authority still active — token accounts can be frozen by the authority holder.');
          if (!parsed.isInitialized) onchain.flags.push('Mint account is not initialized — unusual, treat with caution.');
          if (top10 !== null && top10 > 0.5) onchain.flags.push(`Top 10 holders own ${(top10 * 100).toFixed(1)}% of supply — very concentrated.`);

          const critical = parsed.mintAuthorityActive && parsed.freezeAuthorityActive && top10 !== null && top10 > 0.5;
          if (critical) {
            verdict = 'suspicious';
            nSuspicious++;
            onchain.flags.push('Critical combination: mint authority AND freeze authority both active while the top 10 holders own over half the supply.');
          } else {
            verdict = 'verified';
            nVerified++;
          }
        }
      }
    }

    // scoring (5 components, board weights)
    const bVol = scoreVolumeSpike(ratio);
    const bMcap = scoreMcapBand(mcap);
    const bLiq = scoreLiquidity(vol);
    const bHold = scoreHolderSpread(top10);
    const bFresh = scoreFreshness({ trending, change24h, newlyListed: newlyListedIds.has(c.id) });
    const breakdown = [
      { component: 'volume_spike', weight: 25, points: bVol.points, value: ratio.toFixed(2), reason: bVol.reason, source: 'CoinGecko /coins/markets', at },
      { component: 'mcap_band', weight: 20, points: bMcap.points, value: String(Math.round(mcap)), reason: bMcap.reason, source: 'CoinGecko /coins/markets', at },
      { component: 'liquidity', weight: 20, points: bLiq.points, value: String(Math.round(vol)), reason: bLiq.reason, source: 'CoinGecko /coins/markets', at },
      { component: 'holder_spread', weight: 20, points: bHold.points, value: top10 === null ? 'unknown' : top10.toFixed(2), reason: bHold.reason, source: 'Solana RPC getTokenLargestAccounts', at },
      { component: 'freshness', weight: 15, points: bFresh.points, value: trending ? 'trending' : `24h ${change24h.toFixed(1)}%`, reason: bFresh.reason, source: 'CoinGecko /search/trending', at },
    ];
    const score = breakdown.reduce((s, b) => s + b.points, 0);

    tokens.push({
      rank: 0, // assigned after sort
      id: c.id, symbol: (c.symbol || '').toUpperCase(), name: c.name || c.id,
      mint: mint || null,
      image: c.image || null,
      price_usd: c.current_price ?? null,
      price_change_24h: change24h,
      market_cap_usd: mcap,
      volume_24h_usd: vol,
      volume_mcap_ratio: Math.round(ratio * 10000) / 10000,
      trending,
      score, verdict,
      score_breakdown: breakdown,
      onchain,
      sources: { coingecko: 'CoinGecko /coins/markets + /coins/{id} (+ /search/trending)', solana: `Solana RPC ${SOLANA_RPC_URL} getAccountInfo/getTokenSupply/getTokenLargestAccounts` },
      updated_at: nowIso(),
    });
  }

  tokens.sort((a, b) => b.score - a.score);
  tokens.forEach((t, i) => { t.rank = i + 1; });

  const radar = {
    generated_at: nowIso(),
    generated_at_wib: wibIso(),
    scan_id: scanId,
    sources: {
      coingecko: { tier: TIER, calls_used: cgStats.calls_used, endpoints: [...cgStats.endpoints].sort() },
      solana_rpc: { endpoint: SOLANA_RPC_URL, calls: rpcStats.calls },
    },
    tokens,
    scan_notes: notes,
  };

  mkdirSync(dirname(OUT_JSON), { recursive: true });
  writeFileSync(OUT_JSON, JSON.stringify(radar, null, 2) + '\n');

  const elapsed = ((Date.now() - scanStart) / 1000).toFixed(1);
  const top5 = tokens.slice(0, 5).map((t) => `  #${t.rank} ${t.symbol} — score ${t.score}/100 — ${t.verdict} — mcap $${fmtMoney(t.market_cap_usd)} — vol $${fmtMoney(t.volume_24h_usd)}`).join('\n');
  const logText = [
    `TailRadar scan ${scanId}`,
    `Generated: ${radar.generated_at} UTC / ${radar.generated_at_wib} WIB`,
    `Duration: ${elapsed}s`,
    `CoinGecko tier: ${TIER} — calls used: ${cgStats.calls_used} (cache hits: ${cgStats.cache_hits}, 429s: ${cgStats.rate_limited})`,
    `Solana RPC: ${SOLANA_RPC_URL} — calls: ${rpcStats.calls}`,
    `Tokens: scanned ${tokens.length} — verified ${nVerified} — suspicious ${nSuspicious} — unverified ${nUnverified} — not-a-solana-token ${nNotSolana}`,
    `Top 5 by score:`,
    top5,
    `Notes: ${notes.length ? '' : 'none'}`,
    ...notes.map((n) => `  - ${n}`),
    `Output: ${OUT_JSON}`,
  ].join('\n') + '\n';
  writeFileSync(LOG_FILE, logText);

  console.log('\n' + logText);
  console.log('DONE — radar.json written.');
}

main().catch((e) => {
  console.error('FATAL scan error:', e);
  process.exit(1);
});
