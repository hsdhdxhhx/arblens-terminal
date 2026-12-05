import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildSlippageCurve,
  computeAmmBuyImpact,
  computeAmmSellImpact,
  computeNetArbitrageEdge,
  fetchLiveMarketSnapshot,
  findOptimalArbitrageSize,
  groupPoolsByAsset,
  optimizeSplitRoute,
  parseGeckoTerminalPools,
} from '../src/market-engine.js';
import { FALLBACK_POOLS } from '../src/fallback-markets.js';

test('Constant-product AMM buy price impact follows exact dx / (x + dx) math', () => {
  // Reserve = $200,000 => one-sided depth x = $100,000
  // Trade = $10,000, fee = 25 bps (0.25%) => dxNet = $9,975
  // Expected impact = 9975 / (100000 + 9975) = 0.09070243237...
  const res = computeAmmBuyImpact(10000, 2.0, 200000, 25);

  const expectedDx = 10000 * (1 - 0.0025);
  const expectedImpact = expectedDx / (100000 + expectedDx);
  const expectedTokens = (expectedDx / 2.0) * (1 - expectedImpact);
  const expectedEffPrice = 10000 / expectedTokens;

  assert.ok(Math.abs(res.dxNet - expectedDx) < 1e-9);
  assert.ok(Math.abs(res.priceImpact - expectedImpact) < 1e-9);
  assert.ok(Math.abs(res.priceImpactBps - expectedImpact * 10000) < 1e-6);
  assert.ok(Math.abs(res.tokensOut - expectedTokens) < 1e-9);
  assert.ok(Math.abs(res.effectivePrice - expectedEffPrice) < 1e-9);
  assert.ok(res.effectivePrice > 2.0, 'Effective buy price must exceed spot price');
});

test('Constant-product AMM sell impact reduces USD proceeds with depth and fee', () => {
  const sell = computeAmmSellImpact(5000, 2.0, 200000, 20);
  const gross = 10000;
  const dxNet = gross * (1 - 0.002);
  const expectedImpact = dxNet / (100000 + dxNet);
  const expectedProceeds = dxNet * (1 - expectedImpact);

  assert.ok(Math.abs(sell.proceedsUsd - expectedProceeds) < 1e-9);
  assert.ok(sell.effectiveSellPrice < 2.0);
});

test('Optimal multi-pool split-routing strictly beats best single-pool execution', () => {
  const wifPools = FALLBACK_POOLS.filter((p) => p.symbol === 'WIF');
  assert.equal(wifPools.length, 4);

  for (const tradeUsd of [10000, 25000, 50000, 100000]) {
    const route = optimizeSplitRoute(wifPools, tradeUsd);

    const totalWeight = route.allocations.reduce((s, a) => s + a.weight, 0);
    const totalAllocatedUsd = route.allocations.reduce((s, a) => s + a.amountUsd, 0);

    assert.ok(Math.abs(totalWeight - 1) < 1e-6, 'Weights must sum to 1');
    assert.ok(Math.abs(totalAllocatedUsd - tradeUsd) < 1e-4, 'Allocated USD must equal trade size');
    assert.ok(route.allocations.length >= 2, 'Large order should split across multiple pools');
    assert.ok(
      route.totalTokensOut > route.bestSinglePool.tokensOut,
      `Split route must yield more tokens than best single pool at $${tradeUsd}`
    );
    assert.ok(
      route.effectivePriceSplit < route.bestSinglePool.effectivePrice,
      `Split effective price must beat single pool at $${tradeUsd}`
    );
    assert.ok(route.bpsSaved > 0, 'bpsSaved must be strictly positive');
    assert.ok(route.usdSaved > 0, 'usdSaved must be strictly positive');
  }
});

test('Slippage curve monotonically shows split-route <= single-pool slippage', () => {
  const fartPools = FALLBACK_POOLS.filter((p) => p.symbol === 'FARTCOIN');
  const curve = buildSlippageCurve(fartPools, 25000);

  assert.ok(curve.length >= 8);
  for (const pt of curve) {
    assert.ok(
      pt.splitSlippageBps <= pt.singleSlippageBps + 1e-6,
      `Split slippage must not exceed single-pool slippage at $${pt.tradeUsd}`
    );
  }
});

test('Net arbitrage edge accounts for buy/sell DEX fees, AMM impact, and Solana priority fee', () => {
  const buyPool = {
    dex: 'PumpSwap',
    priceUsd: 1.0,
    reserveUsd: 500000,
    feeBps: 30,
  };
  const sellPool = {
    dex: 'Orca',
    priceUsd: 1.04, // 400 bps gross spread
    reserveUsd: 500000,
    feeBps: 20,
  };

  const edge = computeNetArbitrageEdge(buyPool, sellPool, 2000, 0.08);
  assert.ok(Math.abs(edge.grossSpreadBps - 400) < 1e-6);
  assert.equal(edge.totalFeeBps, 50);
  assert.equal(edge.solanaPriorityFeeUsd, 0.08);
  assert.ok(edge.profitable, '400 bps spread on $500k pools should be profitable at $2k');
  assert.ok(edge.netProfitUsd > 0);

  // Oversized trade ($25k) on $500k pools should turn unprofitable due to 2-leg AMM slippage
  const oversizedEdge = computeNetArbitrageEdge(buyPool, sellPool, 25000, 0.08);
  assert.equal(oversizedEdge.profitable, false);
  assert.ok(oversizedEdge.netProfitUsd < 0);

  // Verify narrow spread (20 bps < 50 bps fees) is unprofitable
  const narrowSell = { ...sellPool, priceUsd: 1.002 };
  const narrowEdge = computeNetArbitrageEdge(buyPool, narrowSell, 2000, 0.08);
  assert.equal(narrowEdge.profitable, false);
  assert.ok(narrowEdge.netProfitUsd < 0);

  // Golden-section optimal arb size should achieve >= profit of arbitrary $500 or $50,000 size
  const opt = findOptimalArbitrageSize(buyPool, sellPool, 0.08);
  const tiny = computeNetArbitrageEdge(buyPool, sellPool, 500, 0.08);
  const huge = computeNetArbitrageEdge(buyPool, sellPool, 50000, 0.08);
  assert.ok(opt.netProfitUsd >= tiny.netProfitUsd);
  assert.ok(opt.netProfitUsd >= huge.netProfitUsd);
});

test('Cross-DEX spread grouping aggregates multi-pool assets and filters singletons', () => {
  const poolsWithSingleton = [
    ...FALLBACK_POOLS,
    {
      id: 'singleton_pool',
      symbol: 'ONLYONE',
      name: 'Singleton Token',
      dex: 'Raydium',
      quoteSymbol: 'SOL',
      priceUsd: 0.5,
      reserveUsd: 100000,
      volume24hUsd: 250000,
      feeBps: 25,
      poolAddress: 'SingletonPoolAddress1111111111111111111',
      priceChange24h: 1.0,
    },
  ];

  const opps = groupPoolsByAsset(poolsWithSingleton, { minPools: 2, tradeUsd: 10000 });
  assert.ok(opps.length >= 7, 'Should group all multi-pool fallback Solana assets');
  assert.ok(
    !opps.some((o) => o.symbol === 'ONLYONE'),
    'Singleton pool should be excluded when minPools=2'
  );

  // Verify descending sort by grossSpreadBps
  for (let i = 1; i < opps.length; i++) {
    assert.ok(opps[i - 1].grossSpreadBps >= opps[i].grossSpreadBps);
  }
});

test('HTTP 429 rate-limit triggers graceful fallback snapshot without throwing', async () => {
  const mock429Fetch = async () => ({
    ok: false,
    status: 429,
    json: async () => ({ status: { error_code: 429 } }),
  });

  const snapshot = await fetchLiveMarketSnapshot({ fetchImpl: mock429Fetch });
  assert.equal(snapshot.source, 'fallback-429');
  assert.equal(snapshot.rateLimited, true);
  assert.ok(snapshot.pools.length >= 20);
  assert.ok(snapshot.spotPrices.SOL > 0);
});

test('GeckoTerminal v2 JSON:API parser extracts canonical Solana DEX pools', () => {
  const mockPayload = {
    data: [
      {
        id: 'solana_pool_1',
        attributes: {
          name: 'WIF / SOL',
          address: 'PoolAddr1',
          base_token_price_usd: '1.95',
          reserve_in_usd: '750000',
          volume_usd: { h24: '2100000' },
          price_change_percentage: { h24: '5.4' },
        },
        relationships: {
          dex: { data: { id: 'raydium-clmm' } },
          base_token: { data: { type: 'token', id: 'tok_wif' } },
          quote_token: { data: { type: 'token', id: 'tok_sol' } },
        },
      },
      {
        id: 'solana_pool_sol',
        attributes: {
          name: 'SOL / USDC',
          address: 'PoolAddrSol',
          base_token_price_usd: '186.5',
          reserve_in_usd: '12000000',
        },
        relationships: {
          dex: { data: { id: 'orca' } },
          base_token: { data: { type: 'token', id: 'tok_sol' } },
          quote_token: { data: { type: 'token', id: 'tok_usdc' } },
        },
      },
    ],
    included: [
      { type: 'token', id: 'tok_wif', attributes: { symbol: 'WIF', name: 'dogwifhat', address: 'MintWIF' } },
      { type: 'token', id: 'tok_sol', attributes: { symbol: 'SOL', name: 'Solana', address: 'MintSOL' } },
      { type: 'token', id: 'tok_usdc', attributes: { symbol: 'USDC', name: 'USD Coin', address: 'MintUSDC' } },
    ],
  };

  const pools = parseGeckoTerminalPools(mockPayload);
  assert.equal(pools.length, 1, 'Should include WIF pool and filter SOL/USDC quote-base pair');
  assert.equal(pools[0].symbol, 'WIF');
  assert.equal(pools[0].dex, 'Raydium');
  assert.equal(pools[0].priceUsd, 1.95);
  assert.equal(pools[0].reserveUsd, 750000);
  assert.equal(pools[0].feeBps, 25);
});
