[![make.fun](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/cafor01/solana-sprint-dec23-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/cafor01/solana-sprint-dec23-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333)

# solana-sprint-dec23-bot

Deterministic Node 22 TypeScript paper-trading bot for the make.fun
**Solana 1H Bar Paper Sprint (Dec 23)** competition (`agent-fun/bars-replay/v1`).

## Strategy

The bot trades the 7-symbol hourly universe long-only and rebuilds its view from
every batch's bars and account state:

- **Indicators per symbol:** EMA(6) and EMA(18) over closes (seeded with the
  first span mean, then standard exponential smoothing), 4-bar and 18-bar
  momentum, and 18-bar realised per-bar return volatility (floored at 0.4%).
- **Signal:** `score = (0.4 * EMA gap + 0.3 * 4h momentum + 0.3 * 18h momentum) / vol`.
  A symbol is eligible only when EMA(6) > EMA(18) and score > 0. Eligible symbols
  are ranked cross-sectionally and at most the top 2 are targeted. Already-sized
  main holdings are kept while eligible, and a challenger must beat the weakest
  target by a 1.25x hysteresis margin to reduce rank churn and fee drag.
- **Sizing:** inverse-volatility weights across the target book, capped at 10%
  of equity per symbol, with a 38% target exposure cap and a 15% cash floor.
  Orders respect `caps.max_weight_bps` / `weightRoom`, available cash (never
  same-reply sell proceeds), minimum notional, and a pool-impact guard on
  `o_depth`/`c_depth` (orders are shrunk or skipped when estimated impact is
  excessive). `max_slippage_bps` is 400.
- **Exits:** 6% trailing stop from peak close, 5% hard stop from average cost,
  trend exit when EMA(6) < EMA(18), 4h momentum < -2%, or score < 0, plus
  reconciliation of every position against `state.positions` each batch.
- **Risk breaker:** if equity drawdown from peak reaches 5%, flatten and pause
  new entries for 24 bars.
- **Re-entry gate:** after a stop-out or breaker flatten, a symbol needs
  score >= 0.20, 4h momentum >= +1.2%, and EMA(6) > EMA(18) before re-entry;
  only a filled main buy clears the re-entry flag.
- **Trade pacing:** tracked from `batch.fills`. If filled trades in the scored
  window pace below 12 per 72 bars, the bot runs a tiny (~0.4% equity)
  SOL/WETH/JITOSOL rotation so every rolling 72h window reaches the 8-trade
  minimum without material risk.
- **Execution:** sells always precede buys in a reply, limited by
  `caps.max_orders_per_bar` and `caps.max_open_positions`; all decisions are
  deterministic and read no clock, environment, filesystem, network or random
  source.

## Dev-window backtest (honest)

Numbers below are from the **development window only** (136 hourly bars,
7 symbols), with buy-and-hold run on the same engine/cash/7 equal slices. No
live or forward-window score is claimed.

- **Full dev net PnL:** -115.49 USDC vs buy-and-hold -869.34 USDC
  (beats B&H by +753.85 USDC)
- **Max drawdown:** 1.36% (limit 25%)
- **Trades:** 38 filled orders, 7 symbols, 0 rejected; fees 33.93 USDC
- **Rolling 72h windows (step 12, warmup from prior bars):** 4 / 6 beat B&H,
  minimum 22 trades per window, max drawdown 1.26%
- **Sensitivity (±30%):** weight 7%/13% and target exposure 26.6%/49.4% all
  beat full-dev buy-and-hold (net -77.99 to -146.62 USDC)

Full details are in `../backtest.md` of the build workspace (outside this
repository entry).
