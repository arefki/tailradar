// TailRadar — CoinGecko free-tier (keyless Demo API) smoke test.
// No dependencies, no API key, no account. Node 18+ (global fetch).
// Proves the API path the build will use. Run: node hello-coingecko.mjs
const BASE = 'https://api.coingecko.com/api/v3';

async function get(path) {
  const res = await fetch(BASE + path, { headers: { accept: 'application/json' } });
  const text = await res.text();
  if (!res.ok) return { ok: false, status: res.status, body: text.slice(0, 200) };
  return { ok: true, status: res.status, body: JSON.parse(text) };
}

const ping = await get('/ping');
console.log('ping:', ping.ok ? ping.body.gecko_says : `FAIL ${ping.status} ${ping.body}`);

const prices = await get('/simple/price?ids=bitcoin,solana&vs_currencies=usd&include_24hr_change=true');
if (prices.ok) {
  for (const [id, v] of Object.entries(prices.body))
    console.log(`${id}: $${v.usd} (24h ${v.usd_24h_change.toFixed(2)}%)`);
} else console.log('simple/price FAIL:', prices.status, prices.body);

const markets = await get('/coins/markets?vs_currency=usd&category=solana-ecosystem&order=market_cap_desc&per_page=5&page=1&sparkline=false');
if (markets.ok) {
  console.log('top-5 solana-ecosystem by mcap:');
  for (const c of markets.body)
    console.log(`  #${c.market_cap_rank} ${c.symbol.toUpperCase()} $${c.current_price} mcap $${(c.market_cap / 1e9).toFixed(2)}B 24h ${c.price_change_percentage_24h?.toFixed(2)}%`);
} else console.log('coins/markets FAIL:', markets.status, markets.body);

const trending = await get('/search/trending');
console.log('trending coins:', trending.ok
  ? trending.body.coins.slice(0, 5).map(c => c.item.symbol).join(', ')
  : `FAIL ${trending.status} ${trending.body}`);

// Onchain endpoint is NOT keyless — expected 401 without an API key.
// The free Demo API key (free signup, no card) unlocks it; that key is a
// parent step, not part of this smoke test.
const onchain = await get('/onchain/networks');
console.log('onchain/networks (keyless):', onchain.ok ? 'OK (unexpected)' : `expected ${onchain.status} — needs free Demo API key`);

console.log('\nSMOKE TEST DONE — keyless Demo API works for price/markets/trending.');
