# ArbLens Terminal

**Cross-DEX Long-Tail Spread, AMM Price-Impact & Smart Order-Routing Simulator Powered by CoinGecko & GeckoTerminal Data**

Built for **Superteam Earn — Long Tail: Trading & Financial Markets with CoinGecko Data**.

---

## Overview

Long-tail Solana markets are fragmented across **Raydium**, **Orca**, **Meteora**, and **PumpSwap**. Executing a `$10k–$100k` order on a single AMM pool incurs steep constant-product price impact, while price dispersion across DEXes creates fleeting cross-DEX arbitrage windows that often disappear once LP fees, two-leg slippage, and Solana priority fees are accounted for.

**ArbLens Terminal** combines live **GeckoTerminal API v2** pool telemetry with **CoinGecko API v3** spot reference prices into an institutional dark trading terminal that lets traders:

1. **Scan Cross-DEX Spreads & Net Arbitrage Edge** across Raydium, Orca, Meteora, and PumpSwap — sortable by Gross Spread (bps), Net Arb Edge (USD), Split-Route Savings (bps), Total Liquidity, and 24h Volume.
2. **Simulate Optimal Multi-Pool Split-Routing** (`$1k` – `$100k`) using an exact convex KKT marginal-output solver, comparing **Best Single-Pool Execution** vs. **ArbLens Optimal Split** with exact **bps saved**, **USD saved**, per-DEX allocation breakdown, and an interactive **SVG Slippage Curve**.
3. **Evaluate Realistic Cross-DEX Arbitrage** with two-sided constant-product AMM slippage, DEX LP fees, Solana priority/Jito tip fee, and a **Golden-Section Peak-Profit Size Optimizer**.
4. **Journal & Backtest Paper Trades** in a persistent local Paper-Trade Execution Log with cumulative P&L / slippage-saved KPIs and one-click CSV export.

---

## Quantitative Models

### 1. Constant-Product AMM Price Impact (`x * y = k`)
For a balanced liquidity pool with total USD reserve $R$ (single-side depth $x = R / 2$), spot price $P_0$, and LP fee rate $f = \text{feeBps} / 10000$:

- Net input after DEX fee: $\Delta x_{\text{net}} = \Delta x \cdot (1 - f)$
- Price impact: $\text{impact} = \frac{\Delta x_{\text{net}}}{x + \Delta x_{\text{net}}}$
- Tokens received: $Q_{\text{out}} = \frac{\Delta x_{\text{net}}}{P_0} \cdot (1 - \text{impact})$
- Effective execution price: $P_{\text{eff}} = \frac{\Delta x}{Q_{\text{out}}}$

### 2. Globally Optimal Convex Split-Routing (KKT Marginal Equalization)
Because each constant-product pool's output function $Q_i(a_i)$ is strictly concave in capital allocation $a_i$, the global optimum across $N$ pools equalizes marginal output $m^* = Q_i'(a_i^*)$ across all active pools:

$$a_i(m) = \max\!\left(0,\; \frac{x_i}{g_i}\left(\sqrt{\frac{g_i}{P_i \cdot m}} - 1\right)\right), \quad g_i = 1 - f_i$$

Binary search over $m$ solves the exact multi-pool split in microseconds, guaranteeing execution equal to or strictly better than any single pool.

### 3. Net Cross-DEX Arbitrage Edge
Simulates buying $\Delta x$ on the cheapest pool, selling the resulting tokens on the highest-priced pool, and subtracting both DEX LP fees, both AMM price impacts, and the configurable Solana priority fee (`$0.08` default). Golden-section search locates the exact trade size maximizing net USD profit.

---

## CoinGecko & GeckoTerminal Integration (BYOK + Graceful Fallback)

- **GeckoTerminal v2**: Pulls live Solana trending and top liquidity pools (`/networks/solana/trending_pools` and `/networks/solana/pools` with `include=base_token,quote_token,dex`).
- **CoinGecko v3**: Pulls macro spot reference prices (`/simple/price`) for SOL and major Solana ecosystem assets.
- **Optional BYOK API Key Drawer**: Users can optionally enter a CoinGecko **Demo** or **Pro** API key directly in the terminal UI. Keys are stored **only in browser `localStorage`** and sent directly to CoinGecko headers (`x-cg-demo-api-key` / `x-cg-pro-api-key`).
- **Resilient HTTP 429 Fallback**: If public endpoints return HTTP 429 (rate-limited) or are offline, ArbLens automatically degrades to a deterministic multi-DEX Solana snapshot (`src/fallback-markets.js`) with clear status telemetry in the header.

---

## Project Structure

```text
coingecko-trading-terminal/
├── index.html                 # Institutional dark trading terminal UI
├── src/
│   ├── main.js                # Terminal state, SVG slippage curve, paper-trade journal, BYOK drawer
│   ├── styles.css             # Responsive dark trading terminal styling
│   ├── market-engine.js       # Live API fetcher, AMM math, KKT split-router, arb optimizer
│   └── fallback-markets.js    # Deterministic multi-DEX Solana fallback snapshot & DEX fee tiers
├── tests/
│   └── trading.test.mjs       # Node test suite verifying AMM math, split-routing, arb edge & 429 fallback
├── vite.config.js             # Vite build config (base: './' for static / GitHub Pages hosting)
├── .env.example               # Placeholder environment variables
├── package.json
└── LICENSE                    # MIT License
```

---

## Quick Start

```bash
# Install dependencies
npm install

# Run unit tests (AMM impact, split-routing, net arb edge, cross-DEX grouping, HTTP 429 fallback)
npm test

# Start local development server
npm run dev

# Build static production bundle (dist/ ready for GitHub Pages)
npm run build
```

---

## License

MIT — see [LICENSE](./LICENSE).
