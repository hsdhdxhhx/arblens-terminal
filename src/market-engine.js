/**
 * ArbLens Terminal — Live CoinGecko / GeckoTerminal Market & Cross-DEX AMM Engine
 *
 * Capabilities:
 * 1. Live Solana pool ingestion from GeckoTerminal API v2 (Raydium, Orca, Meteora, PumpSwap)
 *    + macro spot reference prices from CoinGecko API v3 (optional BYOK Demo/Pro key).
 * 2. Graceful HTTP 429 & offline fallback to deterministic multi-DEX market snapshots.
 * 3. Constant-Product AMM price impact (dx / (x + dx)), effective execution price,
 *    net cross-DEX arbitrage edge (after DEX fees + Solana priority fee),
 *    and globally optimal convex split-route allocation across multiple pools.
 */

import { DEX_FEE_BPS, FALLBACK_POOLS, FALLBACK_SPOT_PRICES } from './fallback-markets.js';

const GECKOTERMINAL_BASE = 'https://api.geckoterminal.com/api/v2';
const COINGECKO_DEMO_BASE = 'https://api.coingecko.com/api/v3';
const COINGECKO_PRO_BASE = 'https://pro-api.coingecko.com/api/v3';

export const SUPPORTED_DEXES = ['Raydium', 'Orca', 'Meteora', 'PumpSwap'];

export const DEFAULT_PRIORITY_FEE_USD = 0.08;

/**
 * Normalize a raw GeckoTerminal DEX identifier into one of our canonical DEX names.
 */
export function normalizeDexName(rawDexId = '') {
  const id = String(rawDexId).toLowerCase();
  if (id.includes('raydium')) return 'Raydium';
  if (id.includes('orca') || id.includes('whirlpool')) return 'Orca';
  if (id.includes('meteora')) return 'Meteora';
  if (id.includes('pump')) return 'PumpSwap';
  return null;
}

/**
 * Constant-Product AMM (x * y = k) Buy Simulation
 *
 * Models a 50/50 liquidity pool with single-side USD depth x = reserveUsd / 2.
 * Net input after LP fee: dx = tradeUsd * (1 - feeRate)
 * Constant-product price impact: impact = dx / (x + dx)
 */
export function computeAmmBuyImpact(tradeUsd, spotPriceUsd, reserveUsd, feeBps = 25) {
  const safeTrade = Math.max(0, Number(tradeUsd) || 0);
  const safePrice = Math.max(1e-12, Number(spotPriceUsd) || 1e-12);
  const safeReserve = Math.max(1, Number(reserveUsd) || 1);
  const feeRate = Math.max(0, Math.min(0.1, (Number(feeBps) || 0) / 10000));

  if (safeTrade === 0) {
    return {
      tradeUsd: 0,
      feeUsd: 0,
      dxNet: 0,
      poolSideDepthUsd: safeReserve / 2,
      priceImpact: 0,
      priceImpactBps: 0,
      feeBps: feeRate * 10000,
      totalCostBps: 0,
      effectivePrice: safePrice,
      tokensOut: 0,
    };
  }

  const x = safeReserve / 2;
  const feeUsd = safeTrade * feeRate;
  const dxNet = safeTrade - feeUsd;
  const priceImpact = dxNet / (x + dxNet);
  const tokensOut = (dxNet / safePrice) * (1 - priceImpact);
  const effectivePrice = tokensOut > 0 ? safeTrade / tokensOut : Infinity;
  const totalCostBps = ((effectivePrice - safePrice) / safePrice) * 10000;

  return {
    tradeUsd: safeTrade,
    feeUsd,
    dxNet,
    poolSideDepthUsd: x,
    priceImpact,
    priceImpactBps: priceImpact * 10000,
    feeBps: feeRate * 10000,
    totalCostBps,
    effectivePrice,
    tokensOut,
  };
}

/**
 * Constant-Product AMM (x * y = k) Sell Simulation
 *
 * Given `tokensIn` sold at `spotPriceUsd` into a pool of `reserveUsd` and `feeBps`.
 */
export function computeAmmSellImpact(tokensIn, spotPriceUsd, reserveUsd, feeBps = 25) {
  const safeTokens = Math.max(0, Number(tokensIn) || 0);
  const safePrice = Math.max(1e-12, Number(spotPriceUsd) || 1e-12);
  const safeReserve = Math.max(1, Number(reserveUsd) || 1);
  const feeRate = Math.max(0, Math.min(0.1, (Number(feeBps) || 0) / 10000));

  if (safeTokens === 0) {
    return {
      tokensIn: 0,
      grossUsd: 0,
      proceedsUsd: 0,
      priceImpact: 0,
      priceImpactBps: 0,
      feeBps: feeRate * 10000,
      effectiveSellPrice: safePrice,
    };
  }

  const x = safeReserve / 2;
  const grossUsd = safeTokens * safePrice;
  const dxNet = grossUsd * (1 - feeRate);
  const priceImpact = dxNet / (x + dxNet);
  const proceedsUsd = dxNet * (1 - priceImpact);
  const effectiveSellPrice = proceedsUsd / safeTokens;

  return {
    tokensIn: safeTokens,
    grossUsd,
    proceedsUsd,
    priceImpact,
    priceImpactBps: priceImpact * 10000,
    feeBps: feeRate * 10000,
    effectiveSellPrice,
  };
}

/**
 * Compute Net Cross-DEX Arbitrage Edge after Buy DEX fee, Sell DEX fee,
 * two-sided AMM price impact, and Solana priority/Jito tip fee.
 */
export function computeNetArbitrageEdge(
  buyPool,
  sellPool,
  tradeUsd,
  solanaPriorityFeeUsd = DEFAULT_PRIORITY_FEE_USD
) {
  const grossSpreadBps =
    buyPool.priceUsd > 0
      ? ((sellPool.priceUsd - buyPool.priceUsd) / buyPool.priceUsd) * 10000
      : 0;

  const buyLeg = computeAmmBuyImpact(
    tradeUsd,
    buyPool.priceUsd,
    buyPool.reserveUsd,
    buyPool.feeBps
  );

  const sellLeg = computeAmmSellImpact(
    buyLeg.tokensOut,
    sellPool.priceUsd,
    sellPool.reserveUsd,
    sellPool.feeBps
  );

  const grossProfitUsd = sellLeg.proceedsUsd - tradeUsd;
  const netProfitUsd = grossProfitUsd - solanaPriorityFeeUsd;
  const netEdgeBps = tradeUsd > 0 ? (netProfitUsd / tradeUsd) * 10000 : 0;

  return {
    buyPool,
    sellPool,
    tradeUsd,
    grossSpreadBps,
    buyImpactBps: buyLeg.priceImpactBps,
    sellImpactBps: sellLeg.priceImpactBps,
    totalFeeBps: buyPool.feeBps + sellPool.feeBps,
    solanaPriorityFeeUsd,
    tokensBought: buyLeg.tokensOut,
    proceedsUsd: sellLeg.proceedsUsd,
    grossProfitUsd,
    netProfitUsd,
    netEdgeBps,
    profitable: netProfitUsd > 0,
  };
}

/**
 * Golden-section search to find the arbitrage trade size that maximizes net USD profit.
 */
export function findOptimalArbitrageSize(
  buyPool,
  sellPool,
  solanaPriorityFeeUsd = DEFAULT_PRIORITY_FEE_USD
) {
  if (sellPool.priceUsd <= buyPool.priceUsd) {
    return computeNetArbitrageEdge(buyPool, sellPool, 1000, solanaPriorityFeeUsd);
  }

  let lo = 100;
  let hi = Math.max(
    1000,
    Math.min(100000, Math.min(buyPool.reserveUsd, sellPool.reserveUsd) * 0.4)
  );
  const phi = (Math.sqrt(5) - 1) / 2;

  for (let i = 0; i < 40; i++) {
    const m1 = hi - phi * (hi - lo);
    const m2 = lo + phi * (hi - lo);
    const p1 = computeNetArbitrageEdge(buyPool, sellPool, m1, solanaPriorityFeeUsd).netProfitUsd;
    const p2 = computeNetArbitrageEdge(buyPool, sellPool, m2, solanaPriorityFeeUsd).netProfitUsd;
    if (p1 < p2) {
      lo = m1;
    } else {
      hi = m2;
    }
  }

  const bestSize = Math.round((lo + hi) / 2);
  return computeNetArbitrageEdge(buyPool, sellPool, bestSize, solanaPriorityFeeUsd);
}

/**
 * Globally Optimal Multi-Pool Split-Route Allocation (Convex Marginal-Output Equalization)
 *
 * For constant-product AMMs, tokens received from pool i for USD allocation a_i is:
 *   out_i(a_i) = (a_i * g_i * x_i) / (P_i * (x_i + a_i * g_i))
 * where g_i = (1 - fee_i), x_i = reserve_i / 2, P_i = priceUsd_i.
 *
 * Its marginal output d(out_i)/da_i = (g_i * x_i^2) / (P_i * (x_i + a_i * g_i)^2)
 * is strictly decreasing and concave. By KKT optimality, all active pools share
 * an equal marginal output m*, giving closed-form inverse:
 *   a_i(m) = max(0, (x_i / g_i) * (sqrt(g_i / (P_i * m)) - 1))
 *
 * Binary search over m yields the exact global optimum in O(N * log(1/eps)).
 */
export function optimizeSplitRoute(pools, tradeUsd) {
  const safePools = (pools || []).filter(
    (p) => p && Number(p.priceUsd) > 0 && Number(p.reserveUsd) > 0
  );
  const safeTrade = Math.max(0, Number(tradeUsd) || 0);

  if (safePools.length === 0) {
    throw new Error('optimizeSplitRoute requires at least one valid pool.');
  }

  // Evaluate every single-pool execution to find the best single-pool benchmark
  const singlePoolResults = safePools.map((pool) => ({
    pool,
    ...computeAmmBuyImpact(safeTrade, pool.priceUsd, pool.reserveUsd, pool.feeBps),
  }));

  singlePoolResults.sort((a, b) => b.tokensOut - a.tokensOut);
  const bestSingle = singlePoolResults[0];

  const cheapestSpotPool = [...safePools].sort((a, b) => a.priceUsd - b.priceUsd)[0];
  const deepestPool = [...safePools].sort((a, b) => b.reserveUsd - a.reserveUsd)[0];

  if (safePools.length === 1 || safeTrade === 0) {
    const singleAlloc = [
      {
        pool: bestSingle.pool,
        amountUsd: safeTrade,
        weight: 1,
        tokensOut: bestSingle.tokensOut,
        priceImpactBps: bestSingle.priceImpactBps,
        feeBps: bestSingle.feeBps,
        effectivePrice: bestSingle.effectivePrice,
      },
    ];

    return {
      tradeUsd: safeTrade,
      allocations: singleAlloc,
      totalTokensOut: bestSingle.tokensOut,
      effectivePriceSplit: bestSingle.effectivePrice,
      splitTotalCostBps: bestSingle.totalCostBps,
      weightedImpactBps: bestSingle.priceImpactBps,
      bestSinglePool: bestSingle,
      cheapestSpotPool,
      deepestPool,
      bpsSaved: 0,
      usdSaved: 0,
      extraTokens: 0,
    };
  }

  // Precompute pool parameters for KKT solver
  const params = safePools.map((pool) => {
    const g = Math.max(0.01, 1 - (Number(pool.feeBps) || 0) / 10000);
    const x = Math.max(1, Number(pool.reserveUsd) / 2);
    const P = Number(pool.priceUsd);
    const maxMarginal = g / P;
    return { pool, g, x, P, maxMarginal };
  });

  const allocForMarginal = (m) => {
    let total = 0;
    const amounts = params.map(({ g, x, P, maxMarginal }) => {
      if (m >= maxMarginal) return 0;
      const a = (x / g) * (Math.sqrt(g / (P * m)) - 1);
      const clamped = Math.max(0, a);
      total += clamped;
      return clamped;
    });
    return { total, amounts };
  };

  let mHigh = Math.max(...params.map((p) => p.maxMarginal));
  let mLow = mHigh * 0.5;
  while (allocForMarginal(mLow).total < safeTrade && mLow > 1e-24) {
    mLow *= 0.25;
  }

  for (let iter = 0; iter < 80; iter++) {
    const mMid = (mLow + mHigh) / 2;
    const { total } = allocForMarginal(mMid);
    if (total > safeTrade) {
      mLow = mMid;
    } else {
      mHigh = mMid;
    }
  }

  const { amounts } = allocForMarginal((mLow + mHigh) / 2);
  const rawSum = amounts.reduce((acc, v) => acc + v, 0) || 1;

  // Normalize to exact tradeUsd to prevent floating-point drift
  const allocations = params
    .map(({ pool }, idx) => {
      const amountUsd = (amounts[idx] / rawSum) * safeTrade;
      const sim = computeAmmBuyImpact(amountUsd, pool.priceUsd, pool.reserveUsd, pool.feeBps);
      return {
        pool,
        amountUsd,
        weight: safeTrade > 0 ? amountUsd / safeTrade : 0,
        tokensOut: sim.tokensOut,
        priceImpactBps: sim.priceImpactBps,
        feeBps: sim.feeBps,
        effectivePrice: sim.effectivePrice,
      };
    })
    .filter((a) => a.amountUsd > 0.01)
    .sort((a, b) => b.amountUsd - a.amountUsd);

  const totalTokensOut = allocations.reduce((sum, a) => sum + a.tokensOut, 0);
  const effectivePriceSplit = totalTokensOut > 0 ? safeTrade / totalTokensOut : Infinity;

  // Reference against cheapest spot price for total execution cost bps
  const refSpot = cheapestSpotPool.priceUsd;
  const splitTotalCostBps = ((effectivePriceSplit - refSpot) / refSpot) * 10000;
  const weightedImpactBps = allocations.reduce(
    (sum, a) => sum + a.weight * a.priceImpactBps,
    0
  );

  const extraTokens = Math.max(0, totalTokensOut - bestSingle.tokensOut);
  const bpsSaved =
    bestSingle.effectivePrice > 0 && effectivePriceSplit < bestSingle.effectivePrice
      ? ((bestSingle.effectivePrice - effectivePriceSplit) / bestSingle.effectivePrice) * 10000
      : 0;
  const usdSaved =
    bestSingle.tokensOut > 0
      ? safeTrade * (extraTokens / bestSingle.tokensOut)
      : 0;

  return {
    tradeUsd: safeTrade,
    allocations,
    totalTokensOut,
    effectivePriceSplit,
    splitTotalCostBps,
    weightedImpactBps,
    bestSinglePool: bestSingle,
    cheapestSpotPool,
    deepestPool,
    bpsSaved,
    usdSaved,
    extraTokens,
  };
}

/**
 * Generate Slippage Curve Data across trade sizes ($1k -> $100k)
 * comparing Best Single-Pool execution vs. ArbLens Optimal Multi-Pool Split.
 */
export function buildSlippageCurve(pools, currentTradeUsd = 25000) {
  const baseSizes = [1000, 2500, 5000, 10000, 25000, 50000, 75000, 100000];
  const uniqueSizes = Array.from(new Set([...baseSizes, Math.round(currentTradeUsd)])).sort(
    (a, b) => a - b
  );

  return uniqueSizes.map((size) => {
    const route = optimizeSplitRoute(pools, size);
    const refSpot = route.cheapestSpotPool.priceUsd;
    const singleSlippageBps =
      ((route.bestSinglePool.effectivePrice - refSpot) / refSpot) * 10000;
    const splitSlippageBps = route.splitTotalCostBps;
    return {
      tradeUsd: size,
      singleSlippageBps: Math.max(0, singleSlippageBps),
      splitSlippageBps: Math.max(0, splitSlippageBps),
      bpsSaved: route.bpsSaved,
      usdSaved: route.usdSaved,
      isCurrent: Math.round(currentTradeUsd) === size,
    };
  });
}

/**
 * Group pools by normalized base asset and compute cross-DEX spread,
 * net arbitrage edge, liquidity depth, and split-route savings.
 */
export function groupPoolsByAsset(
  pools,
  {
    tradeUsd = 10000,
    solanaPriorityFeeUsd = DEFAULT_PRIORITY_FEE_USD,
    spotPrices = FALLBACK_SPOT_PRICES,
    minPools = 2,
  } = {}
) {
  const map = new Map();

  for (const pool of pools || []) {
    if (!pool || !pool.symbol || !(pool.priceUsd > 0) || !(pool.reserveUsd > 0)) continue;
    const key = String(pool.symbol).toUpperCase().trim();
    if (!map.has(key)) {
      map.set(key, {
        symbol: key,
        name: pool.name || key,
        baseMint: pool.baseMint || '',
        pools: [],
      });
    }
    const entry = map.get(key);
    // Avoid exact duplicate pool addresses
    if (!entry.pools.some((p) => p.poolAddress && p.poolAddress === pool.poolAddress)) {
      entry.pools.push(pool);
    }
  }

  const opportunities = [];

  for (const group of map.values()) {
    if (group.pools.length < minPools) continue;

    // Sort pools by spot price ascending (cheapest buy -> highest sell)
    const sortedByPrice = [...group.pools].sort((a, b) => a.priceUsd - b.priceUsd);
    const bestBuyPool = sortedByPrice[0];
    const bestSellPool = sortedByPrice[sortedByPrice.length - 1];

    const grossSpreadBps =
      ((bestSellPool.priceUsd - bestBuyPool.priceUsd) / bestBuyPool.priceUsd) * 10000;

    const arbAtTradeSize = computeNetArbitrageEdge(
      bestBuyPool,
      bestSellPool,
      tradeUsd,
      solanaPriorityFeeUsd
    );

    const optimalArb = findOptimalArbitrageSize(
      bestBuyPool,
      bestSellPool,
      solanaPriorityFeeUsd
    );

    const splitRoute = optimizeSplitRoute(group.pools, tradeUsd);

    const totalLiquidityUsd = group.pools.reduce((sum, p) => sum + p.reserveUsd, 0);
    const totalVolume24hUsd = group.pools.reduce((sum, p) => sum + (p.volume24hUsd || 0), 0);
    const dexes = Array.from(new Set(group.pools.map((p) => p.dex)));
    const avgChange24h =
      group.pools.reduce((sum, p) => sum + (Number(p.priceChange24h) || 0), 0) /
      group.pools.length;

    const refSpotUsd = spotPrices[group.symbol] || null;
    const spotDeviationBps =
      refSpotUsd && refSpotUsd > 0
        ? ((bestBuyPool.priceUsd - refSpotUsd) / refSpotUsd) * 10000
        : null;

    opportunities.push({
      symbol: group.symbol,
      name: group.name,
      baseMint: group.baseMint,
      pools: sortedByPrice,
      poolCount: group.pools.length,
      dexes,
      bestBuyPool,
      bestSellPool,
      grossSpreadBps,
      arbAtTradeSize,
      optimalArb,
      splitRoute,
      totalLiquidityUsd,
      totalVolume24hUsd,
      avgChange24h,
      refSpotUsd,
      spotDeviationBps,
    });
  }

  return opportunities.sort((a, b) => b.grossSpreadBps - a.grossSpreadBps);
}

/**
 * Parse GeckoTerminal v2 JSON:API pool response into ArbLens canonical pool objects.
 */
export function parseGeckoTerminalPools(payload) {
  if (!payload || !Array.isArray(payload.data)) return [];

  const includedMap = new Map();
  for (const item of payload.included || []) {
    includedMap.set(`${item.type}:${item.id}`, item);
  }

  const parsed = [];

  for (const item of payload.data) {
    const attrs = item.attributes || {};
    const rels = item.relationships || {};

    const rawDexId = rels?.dex?.data?.id || '';
    const dex = normalizeDexName(rawDexId);
    if (!dex) continue;

    const baseTokenRef = rels?.base_token?.data;
    const quoteTokenRef = rels?.quote_token?.data;
    const baseToken = baseTokenRef ? includedMap.get(`${baseTokenRef.type}:${baseTokenRef.id}`) : null;
    const quoteToken = quoteTokenRef ? includedMap.get(`${quoteTokenRef.type}:${quoteTokenRef.id}`) : null;

    const symbol = String(
      baseToken?.attributes?.symbol ||
        (attrs.name ? attrs.name.split('/')[0].trim() : '')
    )
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '');

    if (!symbol || symbol === 'SOL' || symbol === 'WSOL' || symbol === 'USDC' || symbol === 'USDT') {
      continue;
    }

    const priceUsd = Number(attrs.base_token_price_usd);
    const reserveUsd = Number(attrs.reserve_in_usd);
    const volume24hUsd = Number(attrs.volume_usd?.h24 || 0);
    const priceChange24h = Number(attrs.price_change_percentage?.h24 || 0);

    if (!(priceUsd > 0) || !(reserveUsd >= 10000)) continue;

    parsed.push({
      id: item.id || `gt_${symbol}_${dex}`,
      symbol,
      name: baseToken?.attributes?.name || symbol,
      baseMint: baseToken?.attributes?.address || '',
      dex,
      quoteSymbol: quoteToken?.attributes?.symbol || 'SOL',
      priceUsd,
      reserveUsd,
      volume24hUsd,
      feeBps: DEX_FEE_BPS[dex] ?? 25,
      poolAddress: attrs.address || item.id,
      priceChange24h,
    });
  }

  return parsed;
}

/**
 * Fetch Live Solana Cross-DEX Market Data from GeckoTerminal v2 + CoinGecko v3
 * with automatic HTTP 429 & network fallback.
 */
export async function fetchLiveMarketSnapshot({
  fetchImpl = globalThis.fetch,
  apiKey = '',
  apiTier = 'demo',
  timeoutMs = 7000,
} = {}) {
  const spotPrices = { ...FALLBACK_SPOT_PRICES };
  let livePools = [];
  let rateLimited = false;
  let geckoTerminalOk = false;
  let coinGeckoOk = false;
  let errorDetail = null;

  const timedFetch = async (url, headers = {}) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url, { headers, signal: controller.signal });
      if (res.status === 429) {
        rateLimited = true;
        throw new Error('HTTP 429 Rate Limit');
      }
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  };

  // 1. Fetch CoinGecko v3 macro spot reference prices (optional BYOK key)
  try {
    const base = apiKey && apiTier === 'pro' ? COINGECKO_PRO_BASE : COINGECKO_DEMO_BASE;
    const cgHeaders = { accept: 'application/json' };
    if (apiKey) {
      cgHeaders[apiTier === 'pro' ? 'x-cg-pro-api-key' : 'x-cg-demo-api-key'] = apiKey;
    }
    const cgUrl =
      `${base}/simple/price?ids=solana,dogwifcoin,bonk,jupiter-exchange-solana,popcat,raydium,pyth-network&vs_currencies=usd`;
    const cgJson = await timedFetch(cgUrl, cgHeaders);
    const idToSymbol = {
      solana: 'SOL',
      dogwifcoin: 'WIF',
      bonk: 'BONK',
      'jupiter-exchange-solana': 'JUP',
      popcat: 'POPCAT',
      raydium: 'RAY',
      'pyth-network': 'PYTH',
    };
    for (const [id, sym] of Object.entries(idToSymbol)) {
      if (cgJson?.[id]?.usd > 0) {
        spotPrices[sym] = cgJson[id].usd;
      }
    }
    coinGeckoOk = true;
  } catch (err) {
    errorDetail = err.message;
  }

  // 2. Fetch GeckoTerminal v2 Solana pools across Raydium, Orca, Meteora, PumpSwap
  try {
    const gtHeaders = { accept: 'application/json' };
    const endpoints = [
      `${GECKOTERMINAL_BASE}/networks/solana/trending_pools?include=base_token,quote_token,dex&page=1`,
      `${GECKOTERMINAL_BASE}/networks/solana/pools?include=base_token,quote_token,dex&page=1`,
    ];

    const results = await Promise.allSettled(endpoints.map((u) => timedFetch(u, gtHeaders)));
    for (const r of results) {
      if (r.status === 'fulfilled') {
        livePools.push(...parseGeckoTerminalPools(r.value));
        geckoTerminalOk = true;
      } else if (r.reason?.message?.includes('429')) {
        rateLimited = true;
        errorDetail = 'HTTP 429 Rate Limit';
      }
    }
  } catch (err) {
    errorDetail = err.message;
  }

  // Check if live pools yield enough multi-DEX assets; if sparse, merge with curated Solana pools
  const liveMulti = groupPoolsByAsset(livePools, { minPools: 2 });
  let finalPools = [];
  let source = 'fallback-offline';

  if (liveMulti.length >= 3) {
    // Live multi-DEX coverage is rich — use live pools directly
    finalPools = livePools;
    source = coinGeckoOk ? 'live' : 'live-geckoterminal';
  } else if (geckoTerminalOk && livePools.length > 0) {
    // Hybrid mode: live GeckoTerminal pools merged with curated multi-DEX reference pools
    const seenAddresses = new Set(livePools.map((p) => p.poolAddress));
    finalPools = [
      ...livePools,
      ...FALLBACK_POOLS.filter((p) => !seenAddresses.has(p.poolAddress)),
    ];
    source = 'hybrid';
  } else {
    finalPools = FALLBACK_POOLS;
    source = rateLimited ? 'fallback-429' : 'fallback-offline';
  }

  return {
    source,
    rateLimited,
    coinGeckoOk,
    geckoTerminalOk,
    errorDetail,
    timestamp: new Date().toISOString(),
    spotPrices,
    pools: finalPools,
  };
}
