# Cash-Default Tide Rider: Top-2 Volatility-Normalised Hourly Momentum, 8-Hour Rebalance, Impact-Capped Sizing

![make.fun badge](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)
![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/chaidir63/sol-hourly-dec26/rank.svg)
![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/chaidir63/sol-hourly-dec26/reward.svg)

[make.fun](https://make.fun) — Bars-replay trading competition.

## Strategy

**Cash-Default Tide Rider** is a volatility-normalised momentum strategy that trades 7 Solana ecosystem tokens (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF) on hourly bars. The bot speaks hello, processes batch, emits orders, and respects the bar lifecycle via the make.fun kit SDK.

### Core logic

1. **Momentum scoring** — Per symbol, computes 6h, 12h and 24h log-returns, hourly volatility (floor 0.2%), and a volatility-normalised score combining those factors.
2. **8-hour rebalance** — Once every 8 bars (after an initial warmup), ranks symbols by score, picks the top 2 that pass entry thresholds (score > 0.75, weighted momentum > 2.0%, m6 > 0, m12 > 0, close > EMA12). Holds use hysteresis (rank <= 5, wm > -0.5%) to avoid churn.
3. **Sizing** — Weight per pick scales with breadth and inverse volatility, clamped 6–15%, total capped at 40% of equity. Buys sized to shortfall vs current position, capped by weight room and a 2% cash buffer. Impact cap loops halving when price impact exceeds 40 bps.
4. **Exits** — Every bar sells if m12 drops below -2.5% or position value is more than 8% below cost. On rebalance, non-pick held positions are sold after an 8-bar minimum hold. Rebuy cooldown: no buy within 8 bars of a sell.
5. **Breadth gate** — If fewer than 43% of symbols have positive m12 (fewer than 3 of 7), no new-symbol buys fire on rebalance (held picks may still be topped up).
6. **Drawdown brake** — If equity falls 12% below peak, weights halve; at 18%, all positions are liquidated and the bot stays cash for 12 bars.
7. **Trade-count guardrail** — Below 8 filled trades, entry thresholds relax to ensure minimum participation.
8. **Volatility skip** — No new position opened in a symbol with hourly vol > 3.5%.

### Paper / Offline replay only

This bot runs exclusively in the bars-replay simulator. No live trading is performed, no server-side PnL is claimed, and no real capital is at risk.
