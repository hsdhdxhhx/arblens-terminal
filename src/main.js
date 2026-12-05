import './styles.css';
import { DEX_COLORS, FALLBACK_POOLS, FALLBACK_SPOT_PRICES } from './fallback-markets.js';
import {
  DEFAULT_PRIORITY_FEE_USD,
  buildSlippageCurve,
  computeNetArbitrageEdge,
  fetchLiveMarketSnapshot,
  findOptimalArbitrageSize,
  groupPoolsByAsset,
  optimizeSplitRoute,
} from './market-engine.js';

const STORAGE_KEYS = {
  journal: 'arblens_paper_trades_v1',
  apiKey: 'arblens_cg_api_key',
  apiTier: 'arblens_cg_api_tier',
};

const state = {
  pools: FALLBACK_POOLS,
  spotPrices: { ...FALLBACK_SPOT_PRICES },
  opportunities: [],
  source: 'initializing',
  lastUpdated: null,
  selectedSymbol: null,
  simMode: 'split', // 'split' | 'arb'
  scannerTradeUsd: 10000,
  simTradeUsd: 25000,
  priorityFeeUsd: DEFAULT_PRIORITY_FEE_USD,
  searchQuery: '',
  dexFilter: 'ALL',
  sortBy: 'grossSpreadBps',
  journal: [],
  apiKey: '',
  apiTier: 'demo',
};

/* ---------- Formatting Helpers ---------- */

function formatUsd(val, compact = false) {
  const num = Number(val) || 0;
  if (compact) {
    if (Math.abs(num) >= 1e9) return `$${(num / 1e9).toFixed(2)}B`;
    if (Math.abs(num) >= 1e6) return `$${(num / 1e6).toFixed(2)}M`;
    if (Math.abs(num) >= 1e3) return `$${(num / 1e3).toFixed(1)}K`;
  }
  const abs = Math.abs(num);
  const sign = num < 0 ? '-' : '';
  return `${sign}$${abs.toLocaleString('en-US', {
    minimumFractionDigits: abs >= 1000 ? 0 : 2,
    maximumFractionDigits: abs >= 1000 ? 2 : 2,
  })}`;
}

function formatPrice(price) {
  const p = Number(price) || 0;
  if (p === 0) return '$0.00';
  if (p >= 100) return `$${p.toFixed(2)}`;
  if (p >= 1) return `$${p.toFixed(4)}`;
  if (p >= 0.01) return `$${p.toFixed(5)}`;
  return `$${p.toFixed(8)}`;
}

function formatBps(bps, showSign = false) {
  const num = Number(bps) || 0;
  const sign = showSign && num > 0 ? '+' : '';
  return `${sign}${num.toFixed(1)} bps`;
}

function formatTokens(amount) {
  const n = Number(amount) || 0;
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(2)}K`;
  return n.toFixed(2);
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function dexColor(dex) {
  return DEX_COLORS[dex] || '#94a3b8';
}

/* ---------- Persistence ---------- */

function loadLocalSettings() {
  try {
    const savedJournal = localStorage.getItem(STORAGE_KEYS.journal);
    if (savedJournal) {
      const parsed = JSON.parse(savedJournal);
      if (Array.isArray(parsed)) state.journal = parsed;
    }
    const savedKey = localStorage.getItem(STORAGE_KEYS.apiKey) || '';
    const savedTier = localStorage.getItem(STORAGE_KEYS.apiTier) || 'demo';
    const envKey = import.meta.env?.VITE_COINGECKO_API_KEY || '';
    const usableEnvKey = envKey && !envKey.includes('your_coingecko') ? envKey : '';

    state.apiKey = savedKey || usableEnvKey;
    state.apiTier = savedTier === 'pro' ? 'pro' : 'demo';
  } catch {
    // Ignore storage errors in restricted environments
  }
}

function saveJournal() {
  try {
    localStorage.setItem(STORAGE_KEYS.journal, JSON.stringify(state.journal));
  } catch {
    // Ignore storage quota errors
  }
}

/* ---------- Data Pipeline ---------- */

function recomputeOpportunities() {
  state.opportunities = groupPoolsByAsset(state.pools, {
    tradeUsd: state.scannerTradeUsd,
    solanaPriorityFeeUsd: state.priorityFeeUsd,
    spotPrices: state.spotPrices,
    minPools: 2,
  });

  if (
    !state.selectedSymbol ||
    !state.opportunities.some((o) => o.symbol === state.selectedSymbol)
  ) {
    state.selectedSymbol = state.opportunities[0]?.symbol || null;
  }
}

async function refreshMarketData() {
  const refreshBtn = document.getElementById('refreshBtn');
  if (refreshBtn) {
    refreshBtn.disabled = true;
    refreshBtn.textContent = '↻ Syncing...';
  }
  updateStatusPill('syncing');

  const snapshot = await fetchLiveMarketSnapshot({
    apiKey: state.apiKey,
    apiTier: state.apiTier,
  });

  state.pools = snapshot.pools;
  state.spotPrices = snapshot.spotPrices;
  state.source = snapshot.source;
  state.lastUpdated = snapshot.timestamp;

  recomputeOpportunities();
  renderAll();

  if (refreshBtn) {
    refreshBtn.disabled = false;
    refreshBtn.textContent = '↻ Refresh';
  }
}

/* ---------- Rendering ---------- */

function updateStatusPill(overrideSource = null) {
  const pill = document.getElementById('dataSourcePill');
  const label = document.getElementById('dataSourceText');
  const src = overrideSource || state.source;

  pill.classList.remove('live', 'hybrid', 'fallback');

  if (src === 'syncing') {
    label.textContent = 'SYNCING FEED...';
  } else if (src === 'live') {
    pill.classList.add('live');
    label.textContent = 'LIVE · GECKOTERMINAL + CG';
  } else if (src === 'live-geckoterminal') {
    pill.classList.add('live');
    label.textContent = 'LIVE · GECKOTERMINAL V2';
  } else if (src === 'hybrid') {
    pill.classList.add('hybrid');
    label.textContent = 'HYBRID · LIVE + REF POOLS';
  } else if (src === 'fallback-429') {
    pill.classList.add('fallback');
    label.textContent = 'FALLBACK (HTTP 429)';
  } else {
    pill.classList.add('fallback');
    label.textContent = 'SNAPSHOT FALLBACK';
  }
}

function renderKpis() {
  document.getElementById('solSpotValue').textContent = formatUsd(state.spotPrices.SOL || 0);
  updateStatusPill();

  const opps = state.opportunities;
  const totalPools = opps.reduce((s, o) => s + o.poolCount, 0);
  const totalLiq = opps.reduce((s, o) => s + o.totalLiquidityUsd, 0);

  document.getElementById('kpiAssets').textContent = String(opps.length);
  document.getElementById('kpiPools').textContent = `${totalPools} active multi-DEX pools`;

  if (opps.length > 0) {
    const topSpread = [...opps].sort((a, b) => b.grossSpreadBps - a.grossSpreadBps)[0];
    document.getElementById('kpiTopSpread').textContent = formatBps(topSpread.grossSpreadBps);
    document.getElementById('kpiTopSpreadAsset').textContent = `${topSpread.symbol} · ${topSpread.bestBuyPool.dex} → ${topSpread.bestSellPool.dex}`;

    const bestArb = [...opps].sort(
      (a, b) => b.optimalArb.netProfitUsd - a.optimalArb.netProfitUsd
    )[0];
    const bestProfit = bestArb.optimalArb.netProfitUsd;
    const edgeEl = document.getElementById('kpiBestNetEdge');
    edgeEl.textContent = `${bestProfit >= 0 ? '+' : ''}${formatUsd(bestProfit)}`;
    edgeEl.className = `kpi-value mono ${bestProfit >= 0 ? 'text-emerald' : 'text-crimson'}`;
    document.getElementById('kpiBestNetEdgeSub').textContent = `${bestArb.symbol} @ ${formatUsd(bestArb.optimalArb.tradeUsd, true)} optimal size`;

    const bestSplit = [...opps].sort(
      (a, b) => b.splitRoute.bpsSaved - a.splitRoute.bpsSaved
    )[0];
    document.getElementById('kpiBestSplitSave').textContent = formatBps(
      bestSplit.splitRoute.bpsSaved
    );
    document.getElementById('kpiBestSplitSaveSub').textContent = `${bestSplit.symbol} (${formatUsd(bestSplit.splitRoute.usdSaved)} @ ${formatUsd(state.scannerTradeUsd, true)})`;
  }

  document.getElementById('kpiTotalLiquidity').textContent = formatUsd(totalLiq, true);
  const timeStr = state.lastUpdated
    ? new Date(state.lastUpdated).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      })
    : '—';
  document.getElementById('kpiLastUpdated').textContent = `Updated ${timeStr}`;
}

function getFilteredOpportunities() {
  const q = state.searchQuery.trim().toLowerCase();
  let list = state.opportunities.filter((o) => {
    if (q) {
      const hay = `${o.symbol} ${o.name}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    if (state.dexFilter !== 'ALL' && !o.dexes.includes(state.dexFilter)) {
      return false;
    }
    return true;
  });

  const sorters = {
    grossSpreadBps: (a, b) => b.grossSpreadBps - a.grossSpreadBps,
    netProfitUsd: (a, b) => b.arbAtTradeSize.netProfitUsd - a.arbAtTradeSize.netProfitUsd,
    splitBpsSaved: (a, b) => b.splitRoute.bpsSaved - a.splitRoute.bpsSaved,
    totalLiquidityUsd: (a, b) => b.totalLiquidityUsd - a.totalLiquidityUsd,
    totalVolume24hUsd: (a, b) => b.totalVolume24hUsd - a.totalVolume24hUsd,
  };

  list.sort(sorters[state.sortBy] || sorters.grossSpreadBps);
  return list;
}

function renderScannerTable() {
  const tbody = document.getElementById('scannerTableBody');
  const filtered = getFilteredOpportunities();

  if (filtered.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7" class="empty-cell">No multi-DEX opportunities match your current filter.</td></tr>`;
    return;
  }

  tbody.innerHTML = filtered
    .map((opp) => {
      const isSelected = opp.symbol === state.selectedSymbol;
      const arb = opp.arbAtTradeSize;
      const netCls = arb.netProfitUsd > 0 ? 'text-emerald' : 'text-crimson';
      const spreadCls =
        opp.grossSpreadBps >= 150
          ? 'badge-emerald'
          : opp.grossSpreadBps >= 75
            ? 'badge-cyan'
            : 'badge-neutral';

      const dexDots = opp.dexes
        .map(
          (d) =>
            `<span class="dex-dot" style="background:${dexColor(d)}" title="${escapeHtml(d)}"></span>`
        )
        .join('');

      return `
        <tr class="${isSelected ? 'selected' : ''}" data-symbol="${escapeHtml(opp.symbol)}">
          <td>
            <div class="asset-cell">
              <div class="asset-sym">
                <span>${escapeHtml(opp.symbol)}</span>
                <span class="dex-mini-dots">${dexDots}</span>
              </div>
              <div class="asset-name">${escapeHtml(opp.name)} · ${opp.poolCount} pools</div>
            </div>
          </td>
          <td>
            <span class="dex-pill" style="border-color:${dexColor(opp.bestBuyPool.dex)}55;color:${dexColor(opp.bestBuyPool.dex)}">${escapeHtml(opp.bestBuyPool.dex)}</span>
            <span class="dex-price-sub mono">${formatPrice(opp.bestBuyPool.priceUsd)}</span>
          </td>
          <td>
            <span class="dex-pill" style="border-color:${dexColor(opp.bestSellPool.dex)}55;color:${dexColor(opp.bestSellPool.dex)}">${escapeHtml(opp.bestSellPool.dex)}</span>
            <span class="dex-price-sub mono">${formatPrice(opp.bestSellPool.priceUsd)}</span>
          </td>
          <td class="num">
            <span class="badge ${spreadCls} mono">${formatBps(opp.grossSpreadBps)}</span>
          </td>
          <td class="num mono">
            <div class="${netCls}" style="font-weight:700">${arb.netProfitUsd >= 0 ? '+' : ''}${formatUsd(arb.netProfitUsd)}</div>
            <div class="text-muted" style="font-size:11px">${formatBps(arb.netEdgeBps, true)}</div>
          </td>
          <td class="num mono">
            <span class="text-amber" style="font-weight:600">+${opp.splitRoute.bpsSaved.toFixed(1)} bps</span>
            <div class="text-muted" style="font-size:11px">${formatUsd(opp.splitRoute.usdSaved)}</div>
          </td>
          <td class="num mono">
            <div>${formatUsd(opp.totalLiquidityUsd, true)}</div>
            <div class="text-muted" style="font-size:11px">Vol ${formatUsd(opp.totalVolume24hUsd, true)}</div>
          </td>
        </tr>
      `;
    })
    .join('');
}

function renderSlippageCurveSvg(pools, currentTradeUsd) {
  const container = document.getElementById('slippageChartContainer');
  const points = buildSlippageCurve(pools, currentTradeUsd);

  const width = 560;
  const height = 210;
  const pad = { top: 18, right: 20, bottom: 32, left: 48 };
  const innerW = width - pad.left - pad.right;
  const innerH = height - pad.top - pad.bottom;

  const maxX = Math.max(100000, currentTradeUsd);
  const minX = 1000;
  const maxY = Math.max(
    40,
    ...points.map((p) => Math.max(p.singleSlippageBps, p.splitSlippageBps))
  ) * 1.12;

  const xScale = (val) => pad.left + ((val - minX) / (maxX - minX)) * innerW;
  const yScale = (val) => pad.top + innerH - (val / maxY) * innerH;

  const singlePath = points
    .map((p, i) => `${i === 0 ? 'M' : 'L'} ${xScale(p.tradeUsd).toFixed(1)} ${yScale(p.singleSlippageBps).toFixed(1)}`)
    .join(' ');

  const splitPath = points
    .map((p, i) => `${i === 0 ? 'M' : 'L'} ${xScale(p.tradeUsd).toFixed(1)} ${yScale(p.splitSlippageBps).toFixed(1)}`)
    .join(' ');

  // Shaded polygon between single-pool curve and split-route curve (alpha saved)
  const areaCoords = [
    ...points.map((p) => `${xScale(p.tradeUsd).toFixed(1)},${yScale(p.singleSlippageBps).toFixed(1)}`),
    ...[...points]
      .reverse()
      .map((p) => `${xScale(p.tradeUsd).toFixed(1)},${yScale(p.splitSlippageBps).toFixed(1)}`),
  ].join(' ');

  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((t) => maxY * t);
  const xTicks = [1000, 25000, 50000, 75000, 100000];

  const currentPt = points.find((p) => p.isCurrent) || points[points.length - 1];
  const cx = xScale(currentPt.tradeUsd);
  const cySingle = yScale(currentPt.singleSlippageBps);
  const cySplit = yScale(currentPt.splitSlippageBps);

  container.innerHTML = `
    <svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Slippage curve comparing single pool versus optimal multi-pool split">
      <defs>
        <linearGradient id="savingsFill" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#10b981" stop-opacity="0.28" />
          <stop offset="100%" stop-color="#10b981" stop-opacity="0.04" />
        </linearGradient>
      </defs>

      <!-- Horizontal gridlines & Y labels -->
      ${yTicks
        .map((tick) => {
          const y = yScale(tick).toFixed(1);
          return `
            <line x1="${pad.left}" y1="${y}" x2="${width - pad.right}" y2="${y}" stroke="#1f2d45" stroke-width="1" />
            <text x="${pad.left - 8}" y="${Number(y) + 3}" fill="#64748b" font-size="10" font-family="JetBrains Mono, monospace" text-anchor="end">${Math.round(tick)} bps</text>
          `;
        })
        .join('')}

      <!-- X axis ticks -->
      ${xTicks
        .map((tick) => {
          const x = xScale(tick).toFixed(1);
          const lbl = tick >= 1000 ? `$${tick / 1000}k` : `$${tick}`;
          return `
            <line x1="${x}" y1="${pad.top}" x2="${x}" y2="${pad.top + innerH}" stroke="#162033" stroke-width="1" />
            <text x="${x}" y="${height - 10}" fill="#64748b" font-size="10" font-family="JetBrains Mono, monospace" text-anchor="middle">${lbl}</text>
          `;
        })
        .join('')}

      <!-- Savings area between curves -->
      <polygon points="${areaCoords}" fill="url(#savingsFill)" />

      <!-- Single-Pool curve -->
      <path d="${singlePath}" fill="none" stroke="#f59e0b" stroke-width="2" stroke-dasharray="5 4" />

      <!-- Optimal Split-Route curve -->
      <path d="${splitPath}" fill="none" stroke="#10b981" stroke-width="2.5" />

      <!-- Current order size vertical marker -->
      <line x1="${cx.toFixed(1)}" y1="${pad.top}" x2="${cx.toFixed(1)}" y2="${pad.top + innerH}" stroke="#06b6d4" stroke-width="1.2" stroke-dasharray="3 3" />
      <circle cx="${cx.toFixed(1)}" cy="${cySingle.toFixed(1)}" r="4" fill="#f59e0b" stroke="#070b12" stroke-width="1.5" />
      <circle cx="${cx.toFixed(1)}" cy="${cySplit.toFixed(1)}" r="4.5" fill="#10b981" stroke="#070b12" stroke-width="1.5" />

      <!-- Savings Callout Tag -->
      <rect x="${Math.min(width - 148, Math.max(pad.left + 6, cx + 8)).toFixed(1)}" y="${Math.max(pad.top + 4, (cySingle + cySplit) / 2 - 14).toFixed(1)}" width="136" height="24" rx="5" fill="#0d1420" stroke="#10b981" stroke-width="1" />
      <text x="${(Math.min(width - 148, Math.max(pad.left + 6, cx + 8)) + 68).toFixed(1)}" y="${(Math.max(pad.top + 4, (cySingle + cySplit) / 2 - 14) + 15).toFixed(1)}" fill="#10b981" font-size="10.5" font-weight="600" font-family="JetBrains Mono, monospace" text-anchor="middle">Saves ${currentPt.bpsSaved.toFixed(1)} bps</text>
    </svg>
  `;
}

function renderSimulator() {
  const opp = state.opportunities.find((o) => o.symbol === state.selectedSymbol);
  if (!opp) return;

  document.getElementById('simAssetTitle').textContent = `${opp.symbol} · ${opp.name}`;
  document.getElementById('simPoolCountBadge').textContent = `${opp.poolCount} pools`;

  const chgBadge = document.getElementById('simChangeBadge');
  const chg = opp.avgChange24h || 0;
  chgBadge.textContent = `${chg >= 0 ? '+' : ''}${chg.toFixed(2)}% 24h`;
  chgBadge.className = `badge mono ${chg >= 0 ? 'badge-emerald' : 'badge-crimson'}`;

  document.getElementById('cgRefSpotLabel').textContent = opp.refSpotUsd
    ? `CG Ref: ${formatPrice(opp.refSpotUsd)}`
    : 'CG Ref: GeckoTerminal Pool Median';

  // Mode visibility
  document.getElementById('splitModeView').classList.toggle('hidden', state.simMode !== 'split');
  document.getElementById('arbModeView').classList.toggle('hidden', state.simMode !== 'arb');
  document.getElementById('tabSplit').classList.toggle('active', state.simMode === 'split');
  document.getElementById('tabArb').classList.toggle('active', state.simMode === 'arb');

  // Compute Split-Route for simTradeUsd
  const split = optimizeSplitRoute(opp.pools, state.simTradeUsd);
  const single = split.bestSinglePool;

  document.getElementById('singleBestDex').textContent = single.pool.dex;
  document.getElementById('singleEffPrice').textContent = formatPrice(single.effectivePrice);
  document.getElementById('singleCostBps').textContent = formatBps(single.totalCostBps);
  document.getElementById('singleImpactBps').textContent = formatBps(single.priceImpactBps);

  document.getElementById('splitSavingsBadge').textContent = `Saves ${split.bpsSaved.toFixed(1)} bps`;
  document.getElementById('splitEffPrice').textContent = formatPrice(split.effectivePriceSplit);
  document.getElementById('splitCostBps').textContent = formatBps(split.splitTotalCostBps);
  document.getElementById('splitUsdSaved').textContent = formatUsd(split.usdSaved);
  document.getElementById('splitTokensSummary').textContent = `Out: ${formatTokens(split.totalTokensOut)} ${opp.symbol}`;

  // Stacked allocation bar
  document.getElementById('allocationStackedBar').innerHTML = split.allocations
    .map(
      (a) =>
        `<div class="stacked-seg" style="width:${(a.weight * 100).toFixed(2)}%;background:${dexColor(a.pool.dex)}" title="${escapeHtml(a.pool.dex)}: ${(a.weight * 100).toFixed(1)}%"></div>`
    )
    .join('');

  // Allocation detail cards
  document.getElementById('allocationList').innerHTML = split.allocations
    .map(
      (a) => `
      <div class="alloc-item">
        <div class="alloc-top">
          <span style="color:${dexColor(a.pool.dex)}">● ${escapeHtml(a.pool.dex)} (${escapeHtml(a.pool.quoteSymbol)})</span>
          <span class="mono">${(a.weight * 100).toFixed(1)}%</span>
        </div>
        <div class="alloc-bottom mono">
          <span>${formatUsd(a.amountUsd)}</span>
          <span>Imp ${a.priceImpactBps.toFixed(1)} bps · Fee ${a.feeBps} bps</span>
        </div>
      </div>
    `
    )
    .join('');

  renderSlippageCurveSvg(opp.pools, state.simTradeUsd);

  // Compute Cross-DEX Arbitrage for simTradeUsd
  const arb = computeNetArbitrageEdge(
    opp.bestBuyPool,
    opp.bestSellPool,
    state.simTradeUsd,
    state.priorityFeeUsd
  );
  const optArb = findOptimalArbitrageSize(
    opp.bestBuyPool,
    opp.bestSellPool,
    state.priorityFeeUsd
  );

  document.getElementById('arbBuyDex').textContent = opp.bestBuyPool.dex;
  document.getElementById('arbBuyDex').style.color = dexColor(opp.bestBuyPool.dex);
  document.getElementById('arbBuyPrice').textContent = formatPrice(opp.bestBuyPool.priceUsd);
  document.getElementById('arbBuyMeta').textContent = `Liq ${formatUsd(opp.bestBuyPool.reserveUsd, true)} · Imp ${arb.buyImpactBps.toFixed(1)} bps · Fee ${opp.bestBuyPool.feeBps} bps`;

  document.getElementById('arbSellDex').textContent = opp.bestSellPool.dex;
  document.getElementById('arbSellDex').style.color = dexColor(opp.bestSellPool.dex);
  document.getElementById('arbSellPrice').textContent = formatPrice(opp.bestSellPool.priceUsd);
  document.getElementById('arbSellMeta').textContent = `Liq ${formatUsd(opp.bestSellPool.reserveUsd, true)} · Imp ${arb.sellImpactBps.toFixed(1)} bps · Fee ${opp.bestSellPool.feeBps} bps`;

  document.getElementById('arbGrossSpread').textContent = formatBps(arb.grossSpreadBps);
  document.getElementById('arbTotalImpact').textContent = formatBps(
    arb.buyImpactBps + arb.sellImpactBps
  );
  document.getElementById('arbTotalFees').textContent = `${arb.totalFeeBps} bps + ${formatUsd(state.priorityFeeUsd)}`;

  const netEl = document.getElementById('arbNetProfit');
  netEl.textContent = `${arb.netProfitUsd >= 0 ? '+' : ''}${formatUsd(arb.netProfitUsd)} (${formatBps(arb.netEdgeBps, true)})`;
  netEl.className = `mono ${arb.netProfitUsd >= 0 ? 'text-emerald' : 'text-crimson'}`;

  document.getElementById('optimalArbSummary').textContent =
    optArb.netProfitUsd > 0
      ? `${formatUsd(optArb.tradeUsd)} → +${formatUsd(optArb.netProfitUsd)} net (${formatBps(optArb.netEdgeBps, true)})`
      : `Spread currently below DEX + priority fee breakeven (${formatBps(arb.grossSpreadBps)} gross)`;
  document.getElementById('applyOptimalArbBtn').dataset.optSize = String(optArb.tradeUsd);

  // Pools mini-table
  document.getElementById('assetPoolsTableBody').innerHTML = opp.pools
    .map(
      (p) => `
      <tr>
        <td><span style="color:${dexColor(p.dex)};font-weight:600">${escapeHtml(p.dex)}</span></td>
        <td class="mono">${escapeHtml(opp.symbol)}/${escapeHtml(p.quoteSymbol)}</td>
        <td class="num mono">${formatPrice(p.priceUsd)}</td>
        <td class="num mono">${formatUsd(p.reserveUsd, true)}</td>
        <td class="num mono">${formatUsd(p.volume24hUsd, true)}</td>
        <td class="num mono">${p.feeBps} bps</td>
      </tr>
    `
    )
    .join('');

  // Paper-trade CTA preview
  const preview = document.getElementById('paperTradePreview');
  if (state.simMode === 'split') {
    preview.textContent = `Split-Route Buy ${formatUsd(state.simTradeUsd)} ${opp.symbol} across ${split.allocations.length} pools · Saves ${split.bpsSaved.toFixed(1)} bps (${formatUsd(split.usdSaved)}) vs ${single.pool.dex}.`;
  } else {
    preview.textContent = `Cross-DEX Arb ${formatUsd(state.simTradeUsd)} ${opp.symbol}: Buy ${opp.bestBuyPool.dex} → Sell ${opp.bestSellPool.dex} · Net ${arb.netProfitUsd >= 0 ? '+' : ''}${formatUsd(arb.netProfitUsd)}.`;
  }
}

function renderJournal() {
  const tbody = document.getElementById('journalTableBody');
  const trades = state.journal;

  const totalVol = trades.reduce((s, t) => s + t.tradeUsd, 0);
  const totalNet = trades.reduce((s, t) => s + t.netUsd, 0);
  const wins = trades.filter((t) => t.netUsd > 0).length;

  document.getElementById('jCount').textContent = String(trades.length);
  document.getElementById('jVolume').textContent = formatUsd(totalVol, true);
  const edgeEl = document.getElementById('jTotalEdge');
  edgeEl.textContent = `${totalNet >= 0 ? '+' : ''}${formatUsd(totalNet)}`;
  edgeEl.className = `mono ${totalNet >= 0 ? 'text-emerald' : 'text-crimson'}`;
  document.getElementById('jWinRate').textContent =
    trades.length > 0 ? `${((wins / trades.length) * 100).toFixed(0)}% (${wins}/${trades.length})` : '—';

  if (trades.length === 0) {
    tbody.innerHTML = `<tr><td colspan="8" class="empty-cell">No paper trades recorded yet. Configure a trade size above and click “Record Paper Trade”.</td></tr>`;
    return;
  }

  tbody.innerHTML = trades
    .map(
      (t) => `
      <tr>
        <td class="mono text-muted">${new Date(t.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</td>
        <td><span class="badge ${t.mode === 'split' ? 'badge-cyan' : 'badge-amber'}">${t.mode === 'split' ? 'SPLIT-ROUTE' : 'CROSS-ARB'}</span></td>
        <td style="font-weight:700">${escapeHtml(t.symbol)}</td>
        <td class="mono" style="font-size:11.5px">${escapeHtml(t.routeSummary)}</td>
        <td class="num mono">${formatUsd(t.tradeUsd)}</td>
        <td class="num mono ${t.edgeBps >= 0 ? 'text-emerald' : 'text-crimson'}">${formatBps(t.edgeBps, true)}</td>
        <td class="num mono ${t.netUsd >= 0 ? 'text-emerald' : 'text-crimson'}" style="font-weight:700">${t.netUsd >= 0 ? '+' : ''}${formatUsd(t.netUsd)}</td>
        <td class="num"><button class="icon-btn delete-trade-btn" data-id="${escapeHtml(t.id)}" type="button" title="Delete entry">✕</button></td>
      </tr>
    `
    )
    .join('');
}

function renderAll() {
  renderKpis();
  renderScannerTable();
  renderSimulator();
  renderJournal();
}

/* ---------- Actions & Event Listeners ---------- */

function recordPaperTrade() {
  const opp = state.opportunities.find((o) => o.symbol === state.selectedSymbol);
  if (!opp) return;

  let entry;
  if (state.simMode === 'split') {
    const split = optimizeSplitRoute(opp.pools, state.simTradeUsd);
    const routeSummary = split.allocations
      .map((a) => `${a.pool.dex} ${(a.weight * 100).toFixed(0)}%`)
      .join(' + ');
    entry = {
      id: `pt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      timestamp: new Date().toISOString(),
      mode: 'split',
      symbol: opp.symbol,
      routeSummary,
      tradeUsd: state.simTradeUsd,
      edgeBps: split.bpsSaved,
      netUsd: split.usdSaved,
    };
  } else {
    const arb = computeNetArbitrageEdge(
      opp.bestBuyPool,
      opp.bestSellPool,
      state.simTradeUsd,
      state.priorityFeeUsd
    );
    entry = {
      id: `pt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      timestamp: new Date().toISOString(),
      mode: 'arb',
      symbol: opp.symbol,
      routeSummary: `Buy ${opp.bestBuyPool.dex} → Sell ${opp.bestSellPool.dex}`,
      tradeUsd: state.simTradeUsd,
      edgeBps: arb.netEdgeBps,
      netUsd: arb.netProfitUsd,
    };
  }

  state.journal.unshift(entry);
  saveJournal();
  renderJournal();
}

function exportJournalCsv() {
  if (state.journal.length === 0) return;
  const header = 'timestamp,mode,symbol,route,trade_usd,edge_bps,net_usd';
  const rows = state.journal.map((t) =>
    [
      t.timestamp,
      t.mode,
      t.symbol,
      `"${t.routeSummary.replace(/"/g, '""')}"`,
      t.tradeUsd.toFixed(2),
      t.edgeBps.toFixed(2),
      t.netUsd.toFixed(2),
    ].join(',')
  );
  const blob = new Blob([[header, ...rows].join('\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `arblens-paper-trades-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

function setApiDrawerOpen(open) {
  document.getElementById('apiDrawer').classList.toggle('hidden', !open);
  document.getElementById('apiDrawerBackdrop').classList.toggle('hidden', !open);
  if (open) {
    document.getElementById('apiKeyInput').value = state.apiKey;
    document.getElementById('apiTierSelect').value = state.apiTier;
  }
}

function bindEvents() {
  document.getElementById('refreshBtn').addEventListener('click', refreshMarketData);

  document.getElementById('searchInput').addEventListener('input', (e) => {
    state.searchQuery = e.target.value;
    renderScannerTable();
  });

  document.getElementById('dexFilters').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-dex]');
    if (!btn) return;
    state.dexFilter = btn.dataset.dex;
    document.querySelectorAll('#dexFilters .pill-btn').forEach((b) => {
      b.classList.toggle('active', b === btn);
    });
    renderScannerTable();
  });

  document.getElementById('sortSelect').addEventListener('change', (e) => {
    state.sortBy = e.target.value;
    renderScannerTable();
  });

  document.getElementById('scannerSizeSelect').addEventListener('change', (e) => {
    state.scannerTradeUsd = Math.max(250, Number(e.target.value) || 10000);
    recomputeOpportunities();
    renderAll();
  });

  document.getElementById('scannerTableBody').addEventListener('click', (e) => {
    const row = e.target.closest('tr[data-symbol]');
    if (!row) return;
    state.selectedSymbol = row.dataset.symbol;
    renderScannerTable();
    renderSimulator();
  });

  document.getElementById('tabSplit').addEventListener('click', () => {
    state.simMode = 'split';
    renderSimulator();
  });

  document.getElementById('tabArb').addEventListener('click', () => {
    state.simMode = 'arb';
    renderSimulator();
  });

  const syncTradeSize = (val) => {
    const clamped = Math.max(250, Math.min(250000, Number(val) || 1000));
    state.simTradeUsd = clamped;
    document.getElementById('tradeSizeInput').value = String(clamped);
    document.getElementById('tradeSizeSlider').value = String(Math.min(100000, clamped));
    renderSimulator();
  };

  document.getElementById('tradeSizeSlider').addEventListener('input', (e) => {
    syncTradeSize(e.target.value);
  });

  document.getElementById('tradeSizeInput').addEventListener('input', (e) => {
    syncTradeSize(e.target.value);
  });

  document.querySelectorAll('.chip-btn[data-size]').forEach((btn) => {
    btn.addEventListener('click', () => syncTradeSize(btn.dataset.size));
  });

  document.getElementById('priorityFeeInput').addEventListener('input', (e) => {
    state.priorityFeeUsd = Math.max(0, Number(e.target.value) || 0);
    recomputeOpportunities();
    renderAll();
  });

  document.getElementById('applyOptimalArbBtn').addEventListener('click', (e) => {
    const optSize = Number(e.currentTarget.dataset.optSize);
    if (optSize > 0) syncTradeSize(optSize);
  });

  document.getElementById('executePaperTradeBtn').addEventListener('click', recordPaperTrade);
  document.getElementById('exportCsvBtn').addEventListener('click', exportJournalCsv);
  document.getElementById('clearJournalBtn').addEventListener('click', () => {
    state.journal = [];
    saveJournal();
    renderJournal();
  });

  document.getElementById('journalTableBody').addEventListener('click', (e) => {
    const btn = e.target.closest('.delete-trade-btn');
    if (!btn) return;
    state.journal = state.journal.filter((t) => t.id !== btn.dataset.id);
    saveJournal();
    renderJournal();
  });

  // BYOK API Key Drawer
  document.getElementById('openApiDrawerBtn').addEventListener('click', () => setApiDrawerOpen(true));
  document.getElementById('closeApiDrawerBtn').addEventListener('click', () => setApiDrawerOpen(false));
  document.getElementById('apiDrawerBackdrop').addEventListener('click', () => setApiDrawerOpen(false));

  document.getElementById('saveApiKeyBtn').addEventListener('click', () => {
    state.apiKey = document.getElementById('apiKeyInput').value.trim();
    state.apiTier = document.getElementById('apiTierSelect').value === 'pro' ? 'pro' : 'demo';
    try {
      localStorage.setItem(STORAGE_KEYS.apiKey, state.apiKey);
      localStorage.setItem(STORAGE_KEYS.apiTier, state.apiTier);
    } catch {
      // Ignore storage errors
    }
    setApiDrawerOpen(false);
    refreshMarketData();
  });

  document.getElementById('clearApiKeyBtn').addEventListener('click', () => {
    state.apiKey = '';
    state.apiTier = 'demo';
    document.getElementById('apiKeyInput').value = '';
    try {
      localStorage.removeItem(STORAGE_KEYS.apiKey);
      localStorage.removeItem(STORAGE_KEYS.apiTier);
    } catch {
      // Ignore storage errors
    }
    setApiDrawerOpen(false);
    refreshMarketData();
  });
}

/* ---------- Bootstrap ---------- */

function init() {
  loadLocalSettings();
  recomputeOpportunities();
  bindEvents();
  renderAll();
  // Hydrate live GeckoTerminal + CoinGecko feeds asynchronously
  refreshMarketData();
}

init();
