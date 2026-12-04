'use strict';
/*
 * TailRadar — static site.
 * The ONLY network request this page makes is fetch('radar.json').
 * No CoinGecko calls, no Solana RPC calls, no external scripts/fonts/images
 * (token images come from radar.json and fall back to a letter avatar).
 */

const WATCHLIST_KEY = 'tailradar-watchlist';
const RADAR_URL = 'radar.json';

const state = {
  data: null,
  sort: 'score',
  filter: 'all',
  search: '',
  selectedId: null,
  watchlist: new Set(loadWatchlist()),
  walletAddress: null,
  walletSigned: false,
};

/* ---------- helpers ---------- */

function el(id) { return document.getElementById(id); }

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtUsd(value) {
  if (value == null || Number.isNaN(Number(value))) return '—';
  const n = Number(value);
  if (n === 0) return '$0';
  if (n < 0.0001) return '$' + n.toExponential(2);
  if (n < 1) return '$' + n.toFixed(4);
  if (n < 1000) return '$' + n.toFixed(2);
  return '$' + n.toLocaleString('en-US', { maximumFractionDigits: 0 });
}

function fmtUsdCompact(value) {
  if (value == null || Number.isNaN(Number(value))) return '—';
  const n = Number(value);
  if (n >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
  if (n >= 1e6) return '$' + (n / 1e6).toFixed(2) + 'M';
  if (n >= 1e3) return '$' + (n / 1e3).toFixed(1) + 'K';
  return fmtUsd(n);
}

function fmtPct(value) {
  if (value == null || Number.isNaN(Number(value))) return '—';
  const n = Number(value);
  const sign = n > 0 ? '+' : '';
  return sign + n.toFixed(2) + '%';
}

function fmtInt(value) {
  if (value == null || Number.isNaN(Number(value))) return '—';
  return Number(value).toLocaleString('en-US');
}

function fmtAuthority(value) {
  if (value === null || value === undefined || value === '') return 'Revoked (none)';
  if (value === 'active') return 'Active (authority set)';
  return String(value);
}

function shortAddress(address) {
  if (!address || address.length < 10) return address || '';
  return address.slice(0, 4) + '…' + address.slice(-4);
}

function verdictLabel(verdict) {
  switch (verdict) {
    case 'verified': return 'Verified';
    case 'unverified': return 'Unverified';
    case 'suspicious': return 'Suspicious';
    case 'not-a-solana-token': return 'Not a Solana token';
    default: return verdict || 'Unknown';
  }
}

function loadWatchlist() {
  try {
    const raw = localStorage.getItem(WATCHLIST_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    return [];
  }
}

function saveWatchlist() {
  try {
    localStorage.setItem(WATCHLIST_KEY, JSON.stringify(Array.from(state.watchlist)));
  } catch (e) {
    /* storage unavailable (private mode, etc.) — watchlist stays in memory */
  }
}

/* ---------- data loading ---------- */

async function loadRadar() {
  try {
    const res = await fetch(RADAR_URL);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    if (!data || !Array.isArray(data.tokens)) throw new Error('radar.json has no tokens array');
    state.data = data;
    el('content-grid').hidden = false;
    renderStatus();
    renderList();
    // Auto-select the top-ranked token so the detail panel is not empty.
    const first = visibleTokens()[0];
    if (first) selectToken(first.id);
  } catch (err) {
    el('status-agent').textContent = 'No scan loaded';
    el('error-state').hidden = false;
    el('error-detail').textContent = 'Load error: ' + err.message;
    console.error('TailRadar: failed to load radar.json', err);
  }
}

/* ---------- status bar ---------- */

function isSample() {
  const notes = (state.data && state.data.scan_notes) || [];
  return notes.some(function (n) {
    return typeof n === 'string' && /sample\s*:\s*true/i.test(n);
  });
}

function renderStatus() {
  const d = state.data;
  const cg = (d.sources && d.sources.coingecko) || {};
  el('status-agent').textContent = 'Scan complete';
  el('status-scan').textContent = d.generated_at_wib || d.generated_at || '—';
  el('status-scanid').textContent = d.scan_id || '—';
  el('status-tier').textContent = cg.tier || '—';
  el('status-calls').textContent = cg.calls_used != null ? String(cg.calls_used) : '—';
  el('status-count').textContent = String(d.tokens.length);
  el('sample-badge').hidden = !isSample();
}

/* ---------- list rendering ---------- */

function visibleTokens() {
  let tokens = state.data.tokens.slice();
  if (state.filter === 'verified') {
    tokens = tokens.filter(function (t) { return t.verdict === 'verified'; });
  } else if (state.filter === 'watchlist') {
    tokens = tokens.filter(function (t) { return state.watchlist.has(t.id); });
  }
  if (state.search) {
    const q = state.search.toLowerCase();
    tokens = tokens.filter(function (t) {
      return [t.symbol, t.name, t.mint, t.id].some(function (v) {
        return v && String(v).toLowerCase().includes(q);
      });
    });
  }
  const key = state.sort;
  tokens.sort(function (a, b) {
    const av = Number(a[key]);
    const bv = Number(b[key]);
    if (Number.isNaN(av) && Number.isNaN(bv)) return 0;
    if (Number.isNaN(av)) return 1;
    if (Number.isNaN(bv)) return -1;
    return bv - av;
  });
  return tokens;
}

function iconHtml(token, sizeClass) {
  const letter = escapeHtml((token.symbol || token.name || '?').charAt(0).toUpperCase());
  const cls = 'token-icon' + (sizeClass ? ' ' + sizeClass : '');
  if (token.image) {
    return '<img class="' + cls + '" src="' + escapeHtml(token.image) + '" alt="" loading="lazy" ' +
      'onerror="this.outerHTML=\'<span class=&quot;' + cls + ' token-icon-fallback&quot; aria-hidden=&quot;true&quot;>' + letter + '</span>\'">';
  }
  return '<span class="' + cls + ' token-icon-fallback" aria-hidden="true">' + letter + '</span>';
}

function scoreClass(score) {
  if (score >= 70) return 'score-high';
  if (score < 40) return 'score-low';
  return '';
}

function renderList() {
  const list = el('radar-list');
  const tokens = visibleTokens();
  el('result-count').textContent = tokens.length + ' of ' + state.data.tokens.length + ' tokens';
  el('empty-state').hidden = tokens.length !== 0;

  list.innerHTML = tokens.map(function (t) {
    const pct = Number(t.price_change_24h);
    const pctCls = pct > 0 ? 'pct-up' : pct < 0 ? 'pct-down' : '';
    const watched = state.watchlist.has(t.id);
    const selected = state.selectedId === t.id;
    return '<li><button type="button" class="radar-row' + (selected ? ' is-selected' : '') + '" data-token-id="' + escapeHtml(t.id) + '" aria-label="' +
      escapeHtml(t.symbol) + ' ' + escapeHtml(t.name) + ', score ' + escapeHtml(t.score) + ', ' + escapeHtml(verdictLabel(t.verdict)) + '">' +
      '<span class="rank">' + escapeHtml(t.rank != null ? t.rank : '—') + '</span>' +
      iconHtml(t) +
      '<span class="token-id"><span class="token-symbol">' + escapeHtml(t.symbol) + '</span><br>' +
      '<span class="token-name">' + escapeHtml(t.name) + '</span></span>' +
      '<span class="cell cell-price"><span class="cell-label">Price</span>' + fmtUsd(t.price_usd) +
      ' <span class="' + pctCls + '">' + fmtPct(t.price_change_24h) + '</span></span>' +
      '<span class="cell cell-mcap"><span class="cell-label">Market cap</span>' + fmtUsdCompact(t.market_cap_usd) + '</span>' +
      '<span class="cell cell-vol"><span class="cell-label">24h volume</span>' + fmtUsdCompact(t.volume_24h_usd) + '</span>' +
      '<span class="score-cell"><span class="score-value">Score ' + escapeHtml(t.score) + ' / 100</span>' +
      '<span class="score-bar" role="img" aria-label="Score ' + escapeHtml(t.score) + ' out of 100"><span class="score-bar-fill ' + scoreClass(Number(t.score)) + '" style="width:' + Math.max(0, Math.min(100, Number(t.score) || 0)) + '%"></span></span>' +
      '<span class="badge badge-' + escapeHtml(t.verdict) + '">' + escapeHtml(verdictLabel(t.verdict)) + '</span></span>' +
      '<span class="star-btn' + (watched ? ' is-watched' : '') + '" role="button" tabindex="0" data-watch-id="' + escapeHtml(t.id) + '" aria-pressed="' + watched + '" aria-label="' + (watched ? 'Remove ' : 'Add ') + escapeHtml(t.symbol) + ' ' + (watched ? 'from' : 'to') + ' watchlist" title="' + (watched ? 'Remove from watchlist' : 'Add to watchlist') + '">' + (watched ? '★' : '☆') + '</span>' +
      '</button></li>';
  }).join('');

  list.querySelectorAll('.radar-row').forEach(function (row) {
    row.addEventListener('click', function (e) {
      if (e.target.closest('[data-watch-id]')) return;
      selectToken(row.getAttribute('data-token-id'));
    });
  });
  list.querySelectorAll('[data-watch-id]').forEach(function (star) {
    star.addEventListener('click', function (e) {
      e.stopPropagation();
      toggleWatchlist(star.getAttribute('data-watch-id'));
    });
    star.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        e.stopPropagation();
        toggleWatchlist(star.getAttribute('data-watch-id'));
      }
    });
  });
}

/* ---------- watchlist ---------- */

function toggleWatchlist(id) {
  if (state.watchlist.has(id)) state.watchlist.delete(id);
  else state.watchlist.add(id);
  saveWatchlist();
  renderList();
  // Keep the detail panel in sync when the toggled token is the selected one
  // (the row star and the detail button must never disagree).
  if (state.selectedId) renderDetail();
  if (state.filter === 'watchlist' && state.selectedId === id && !state.watchlist.has(id)) {
    // keep the detail panel showing the token even if it leaves the list
  }
}

/* ---------- detail panel ---------- */

function selectToken(id) {
  state.selectedId = id;
  renderList();
  renderDetail();
}

function renderDetail() {
  const panel = el('detail-panel');
  const t = state.data.tokens.find(function (x) { return x.id === state.selectedId; });
  if (!t) {
    panel.innerHTML = '<p class="detail-placeholder">Select a token from the radar to see its full score breakdown and on-chain verification.</p>';
    return;
  }

  const pct = Number(t.price_change_24h);
  const pctCls = pct > 0 ? 'pct-up' : pct < 0 ? 'pct-down' : '';
  const watched = state.watchlist.has(t.id);
  const bd = Array.isArray(t.score_breakdown) ? t.score_breakdown : [];
  const oc = t.onchain || {};
  const flags = Array.isArray(oc.flags) ? oc.flags : [];

  const breakdownHtml = bd.length ? bd.map(function (c) {
    return '<div class="breakdown-row">' +
      '<div class="breakdown-top"><span>' + escapeHtml(c.component) + '</span>' +
      '<span class="points">' + escapeHtml(c.points) + ' / ' + escapeHtml(c.weight) + ' pts</span></div>' +
      '<div>Value: <span class="breakdown-value">' + escapeHtml(c.value) + '</span></div>' +
      '<p class="breakdown-reason">' + escapeHtml(c.reason) + '</p>' +
      '<div class="breakdown-meta">Source: ' + escapeHtml(c.source) + (c.at ? ' &middot; ' + escapeHtml(c.at) : '') + '</div>' +
      '</div>';
  }).join('') : '<p class="detail-sources">No score breakdown available for this token.</p>';

  const solscan = t.mint
    ? '<a href="https://solscan.io/token/' + escapeHtml(t.mint) + '" target="_blank" rel="noopener">View on Solscan</a>'
    : '—';

  panel.innerHTML =
    '<div class="detail-head">' + iconHtml(t) +
    '<div><h2>' + escapeHtml(t.symbol) + ' <span class="badge badge-' + escapeHtml(t.verdict) + '">' + escapeHtml(verdictLabel(t.verdict)) + '</span></h2>' +
    '<div class="token-name">' + escapeHtml(t.name) + ' &middot; Rank #' + escapeHtml(t.rank != null ? t.rank : '—') + '</div></div></div>' +
    '<div class="detail-price-row">' +
    '<span class="cell-price">' + fmtUsd(t.price_usd) + '</span>' +
    '<span class="' + pctCls + '">' + fmtPct(t.price_change_24h) + ' (24h)</span>' +
    '<span>Market cap ' + fmtUsdCompact(t.market_cap_usd) + '</span>' +
    '<span>24h volume ' + fmtUsdCompact(t.volume_24h_usd) + '</span>' +
    '<span>Vol/MCap ' + escapeHtml(t.volume_mcap_ratio != null ? Number(t.volume_mcap_ratio).toFixed(2) : '—') + '</span>' +
    (t.trending ? '<span class="badge badge-verified">Trending</span>' : '') +
    '</div>' +
    '<button type="button" class="btn" id="detail-watch-btn" aria-pressed="' + watched + '">' +
    (watched ? '★ Remove from watchlist' : '☆ Add to watchlist') + '</button>' +

    '<div class="detail-section"><h3>Score breakdown — ' + escapeHtml(t.score) + ' / 100</h3>' +
    '<div class="breakdown">' + breakdownHtml + '</div></div>' +

    '<div class="detail-section"><h3>On-chain verification (Solana)</h3>' +
    '<dl class="facts">' +
    '<dt>Mint address</dt><dd class="mono">' + escapeHtml(t.mint || '—') + ' ' + solscan + '</dd>' +
    '<dt>Mint exists</dt><dd>' + (oc.mint_exists ? 'Yes' : oc.mint_exists === false ? 'No' : 'Unknown') + '</dd>' +
    '<dt>Supply</dt><dd>' + fmtInt(oc.supply) + '</dd>' +
    '<dt>Decimals</dt><dd>' + escapeHtml(oc.decimals != null ? oc.decimals : '—') + '</dd>' +
    '<dt>Mint authority</dt><dd>' + escapeHtml(fmtAuthority(oc.mint_authority)) + '</dd>' +
    '<dt>Freeze authority</dt><dd>' + escapeHtml(fmtAuthority(oc.freeze_authority)) + '</dd>' +
    '<dt>Top-10 holder share</dt><dd>' + (oc.top10_holder_share != null ? (Number(oc.top10_holder_share) * 100).toFixed(1) + '%' : 'Unknown') + '</dd>' +
    '<dt>RPC check</dt><dd>' + (oc.rpc_ok ? 'OK' : 'Failed') + ' &middot; checked ' + escapeHtml(oc.checked_at || '—') + '</dd>' +
    '</dl>' +
    (flags.length
      ? '<ul class="flags">' + flags.map(function (f) { return '<li>' + escapeHtml(f) + '</li>'; }).join('') + '</ul>'
      : '<ul class="flags"><li class="flag-ok">No flags</li></ul>') +
    '</div>' +

    '<div class="detail-section"><h3>Sources</h3>' +
    '<p class="detail-sources">CoinGecko: ' + escapeHtml((t.sources && t.sources.coingecko) || '—') + '</p>' +
    '<p class="detail-sources">Solana: ' + escapeHtml((t.sources && t.sources.solana) || '—') + '</p>' +
    '<p class="detail-sources">Updated: ' + escapeHtml(t.updated_at || '—') + '</p>' +
    '</div>';

  el('detail-watch-btn').addEventListener('click', function () {
    toggleWatchlist(t.id);
    renderDetail();
  });
}

/* ---------- wallet (sign-only, optional) ---------- */

function renderWallet() {
  const btn = el('wallet-btn');
  const hint = el('wallet-hint');
  const status = el('wallet-status');
  if (state.walletSigned && state.walletAddress) {
    btn.textContent = shortAddress(state.walletAddress);
    btn.disabled = true;
    status.hidden = false;
    status.innerHTML = 'Connected: <span class="addr">' + escapeHtml(shortAddress(state.walletAddress)) + '</span> &mdash; Watchlist signed ✓';
    hint.hidden = true;
  } else if (state.walletAddress) {
    btn.textContent = shortAddress(state.walletAddress);
    status.hidden = false;
    status.textContent = 'Connected: ' + shortAddress(state.walletAddress) + ' — click again to sign your watchlist.';
    hint.hidden = true;
  } else {
    btn.textContent = 'Connect wallet';
    btn.disabled = false;
    status.hidden = true;
    hint.hidden = false;
  }
}

async function connectWallet() {
  const btn = el('wallet-btn');
  if (!window.solana) {
    el('wallet-hint').hidden = false;
    el('wallet-hint').textContent = 'No Solana wallet detected. Install Phantom to sign your watchlist (optional — watchlist works unsigned too).';
    return;
  }
  try {
    btn.disabled = true;
    btn.textContent = 'Connecting…';
    const provider = window.solana;
    const resp = await provider.connect();
    const address = (resp && resp.publicKey && resp.publicKey.toString()) ||
      (provider.publicKey && provider.publicKey.toString());
    if (!address) throw new Error('Wallet did not return an address');
    state.walletAddress = address;

    // Sign-only verification of the watchlist: no transaction, no SOL spent.
    const message = 'TailRadar watchlist verification — ' + address + ' — ' + new Date().toISOString();
    const encoded = new TextEncoder().encode(message);
    if (typeof provider.signMessage !== 'function') {
      throw new Error('Wallet does not support signMessage');
    }
    await provider.signMessage(encoded, 'utf8');
    state.walletSigned = true;
    renderWallet();
  } catch (err) {
    console.error('TailRadar: wallet connect/sign failed', err);
    state.walletSigned = false;
    btn.disabled = false;
    btn.textContent = state.walletAddress ? shortAddress(state.walletAddress) : 'Connect wallet';
    el('wallet-status').hidden = false;
    el('wallet-status').textContent = 'Wallet sign cancelled or failed — watchlist still works unsigned.';
  }
}

/* ---------- wiring ---------- */

el('sort-select').addEventListener('change', function (e) {
  state.sort = e.target.value;
  renderList();
});

el('search-input').addEventListener('input', function (e) {
  state.search = e.target.value.trim();
  renderList();
});

document.querySelectorAll('[data-filter]').forEach(function (btn) {
  btn.addEventListener('click', function () {
    state.filter = btn.getAttribute('data-filter');
    document.querySelectorAll('[data-filter]').forEach(function (b) {
      const active = b === btn;
      b.classList.toggle('is-active', active);
      b.setAttribute('aria-pressed', String(active));
    });
    renderList();
  });
});

el('wallet-btn').addEventListener('click', connectWallet);

renderWallet();
loadRadar();
