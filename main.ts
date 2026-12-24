// Deterministic momentum / trend-following paper trading bot for agent-fun/bars-replay/v1.
// Long only, top-2 cross-sectional selection, inverse-volatility sizing, stop losses,
// drawdown circuit breaker, and tiny liquidity rotations to keep every window active.
// No clock, environment, filesystem, network or randomness is read.

import {
  BPS,
  runBars,
  type BarsState,
  type BuyInput,
  type SellInput,
} from './vendor/makefun-bars.ts';

// ------------------------------------------------------------------ strategy parameters
const FAST_SPAN = 6;
const SLOW_SPAN = 18;
const MOM4_BARS = 4;
const MOM18_BARS = 18;
const VOL_BARS = 18;
const VOL_FLOOR = 0.004;
const EMA_WEIGHT = 0.4;
const MOM4_WEIGHT = 0.3;
const MOM18_WEIGHT = 0.3;

const MAX_HOLDINGS = 2;
const REPLACE_MARGIN = 1.25;
const MAX_SYMBOL_WEIGHT_BPS = 1000n; // 10% of equity per symbol
const TARGET_EXPOSURE_BPS = 3800n; // 38% target gross exposure
const CASH_FLOOR_BPS = 1500n; // 15% cash floor

const TRAILING_STOP_RATIO = 94n; // exit when close <= 94% of peak close (6% trailing)
const HARD_STOP_RATIO = 95n; // exit when position value <= 95% of average cost (5% hard stop)
const TREND_MOM4_EXIT = -0.02; // 4h momentum below -2%

const DRAWDOWN_BREAKER_PCT = 5n; // flatten at 5% drawdown from equity peak
const BREAKER_PAUSE_BARS = 24;
const REENTRY_MIN_SCORE = 0.20;
const REENTRY_MIN_MOM4 = 0.012;

const MAX_SLIPPAGE_BPS = 400;
const MAX_EST_IMPACT_BPS = 80;
const PACING_TARGET_TRADES = 12;
const PACING_WINDOW_BARS = 72;
const PACING_NOTIONAL_BPS = 40n; // 0.4% of equity per tiny rotation
const LIQUID_SYMBOLS = ['SOL', 'WETH', 'JITOSOL'] as const;

// ------------------------------------------------------------------ indicators
interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

interface SymbolData {
  closes: number[];
  fast: Ema;
  slow: Ema;
  vol: number | null;
  mom4: number | null;
  mom18: number | null;
  emaGap: number | null;
  score: number | null;
  trendUp: boolean;
}

const series = new Map<string, SymbolData>();

function stepEma(ema: Ema, close: number): void {
  if (ema.value !== null) {
    ema.value += (2 / (ema.span + 1)) * (close - ema.value);
    return;
  }
  ema.warm.push(close);
  if (ema.warm.length === ema.span) {
    let sum = 0;
    for (const x of ema.warm) sum += x;
    ema.value = sum / ema.span;
  }
}

function updateSymbol(symbol: string, closeRaw: bigint): SymbolData {
  let data = series.get(symbol);
  if (data === undefined) {
    data = {
      closes: [],
      fast: { span: FAST_SPAN, warm: [], value: null },
      slow: { span: SLOW_SPAN, warm: [], value: null },
      vol: null,
      mom4: null,
      mom18: null,
      emaGap: null,
      score: null,
      trendUp: false,
    };
    series.set(symbol, data);
  }
  const close = Number(closeRaw);
  data.closes.push(close);
  stepEma(data.fast, close);
  stepEma(data.slow, close);

  const len = data.closes.length;
  if (len >= VOL_BARS + 1) {
    const returns: number[] = [];
    for (let i = len - VOL_BARS; i < len; i++) {
      returns.push(data.closes[i]! / data.closes[i - 1]! - 1);
    }
    let mean = 0;
    for (const r of returns) mean += r;
    mean /= returns.length;
    let variance = 0;
    for (const r of returns) {
      const d = r - mean;
      variance += d * d;
    }
    variance /= returns.length;
    const realized = Math.sqrt(variance);
    data.vol = realized > VOL_FLOOR ? realized : VOL_FLOOR;
  }
  if (len >= MOM4_BARS + 1) {
    data.mom4 = close / data.closes[len - 1 - MOM4_BARS]! - 1;
  }
  if (len >= MOM18_BARS + 1) {
    data.mom18 = close / data.closes[len - 1 - MOM18_BARS]! - 1;
  }
  if (data.fast.value !== null && data.slow.value !== null && data.slow.value !== 0) {
    data.emaGap = (data.fast.value - data.slow.value) / data.slow.value;
    data.trendUp = data.fast.value > data.slow.value;
  }
  if (data.vol !== null && data.mom4 !== null && data.mom18 !== null && data.emaGap !== null) {
    const raw = EMA_WEIGHT * data.emaGap + MOM4_WEIGHT * data.mom4 + MOM18_WEIGHT * data.mom18;
    data.score = raw / data.vol;
  } else {
    data.score = null;
  }
  return data;
}

function isEligible(data: SymbolData | undefined): data is SymbolData {
  return (
    data !== undefined &&
    data.trendUp &&
    data.score !== null &&
    data.score > 0 &&
    data.mom4 !== null &&
    data.mom18 !== null &&
    data.vol !== null
  );
}

function passesReentryGate(data: SymbolData | undefined): boolean {
  return (
    data !== undefined &&
    data.score !== null &&
    data.score >= REENTRY_MIN_SCORE &&
    data.mom4 !== null &&
    data.mom4 >= REENTRY_MIN_MOM4 &&
    data.fast.value !== null &&
    data.slow.value !== null &&
    data.fast.value > data.slow.value
  );
}

// ------------------------------------------------------------------ module state
interface PendingInfo {
  kind: 'main' | 'pace';
  symbol: string;
  side: 'buy' | 'sell';
}

const pendingOrders = new Map<string, PendingInfo>();
const reentryFlags = new Set<string>();
const mainHeld = new Set<string>();
const peaks = new Map<string, bigint>();

let peakEquity = 0n;
let breakerUntil = -1;
let filledTrades = 0;
let orderCounter = 0;

function freshId(prefix: string): string {
  orderCounter++;
  return `${prefix}${orderCounter}`;
}

function shrinkBuyForImpact(state: BarsState, symbol: string, amount: bigint): bigint {
  const impact = state.impactBps(symbol, amount);
  if (impact === null || impact <= BigInt(MAX_EST_IMPACT_BPS)) return amount;
  return (amount * BigInt(MAX_EST_IMPACT_BPS)) / impact;
}

function shrinkSellQtyForImpact(state: BarsState, symbol: string, qty: bigint): bigint {
  const value = state.value(symbol, qty);
  const impact = state.impactBps(symbol, value);
  if (impact === null || impact <= BigInt(MAX_EST_IMPACT_BPS)) return qty;
  const shrunkValue = (value * BigInt(MAX_EST_IMPACT_BPS)) / impact;
  if (value === 0n) return qty;
  return (qty * shrunkValue) / value;
}

function qtyForNotional(state: BarsState, symbol: string, notional: bigint): bigint {
  const close = state.close(symbol);
  const scale = state.symbols.get(symbol);
  if (close === null || scale === undefined || close === 0n) return 0n;
  const numerator = notional * 10n ** BigInt(scale.qty_scale + scale.price_scale);
  const denominator = close * 10n ** BigInt(state.hello.capital.quote_scale);
  return numerator / denominator;
}

await runBars({
  onHello(state) {
    peakEquity = state.equity;
  },

  onBatch(state, batch) {
    // 1. Feed every bar in the batch into the per-symbol close history and indicators.
    for (const bar of batch.bars) updateSymbol(bar.symbol, BigInt(bar.c));

    // 2. Reconcile peak closes for positions currently held.
    for (const [symbol, pos] of state.positions) {
      if (pos.qty <= 0n) continue;
      const close = state.close(symbol);
      if (close === null) continue;
      const old = peaks.get(symbol);
      if (old === undefined || close > old) peaks.set(symbol, close);
    }
    for (const symbol of [...peaks.keys()]) {
      if (!state.positions.has(symbol)) peaks.delete(symbol);
    }

    // 3. Track fills from the previous reply and clear re-entry flags on filled main buys.
    for (const fill of batch.fills) {
      const info = pendingOrders.get(fill.client_id);
      if (fill.status === 'filled') {
        filledTrades++;
        if (info !== undefined && info.side === 'buy' && info.kind === 'main') {
          reentryFlags.delete(fill.symbol);
          mainHeld.add(fill.symbol);
        }
      }
      if (info !== undefined) pendingOrders.delete(fill.client_id);
    }
    for (const symbol of [...mainHeld]) {
      if (!state.positions.has(symbol)) mainHeld.delete(symbol);
    }

    if (state.warmingUp) return [];

    const { caps, fees } = state.hello;
    const maxOrders = caps.max_orders_per_bar;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const equity = state.equity;
    const closeOf = (symbol: string): bigint | null => state.close(symbol);

    // 4. Drawdown circuit breaker.
    let breakerTriggered = false;
    if (peakEquity > 0n) {
      if (
        state.seq > breakerUntil &&
        (peakEquity - equity) * 100n >= peakEquity * DRAWDOWN_BREAKER_PCT
      ) {
        breakerTriggered = true;
        breakerUntil = state.seq + BREAKER_PAUSE_BARS;
        peakEquity = equity;
      } else if (equity > peakEquity) {
        peakEquity = equity;
      }
    }

    if (breakerTriggered || state.seq <= breakerUntil) {
      const sells: SellInput[] = [];
      for (const { symbol } of state.hello.symbols) {
        if (sells.length >= maxOrders) break;
        const held = state.positions.get(symbol);
        if (held === undefined || held.qty <= 0n) continue;
        if (breakerTriggered) reentryFlags.add(symbol);
        let qty = shrinkSellQtyForImpact(state, symbol, held.qty);
        if (qty <= 0n) continue;
        if (qty > held.qty) qty = held.qty;
        if (qty < held.qty && state.value(symbol, qty) < minNotional) continue;
        const id = freshId('s');
        pendingOrders.set(id, { kind: 'pace', symbol, side: 'sell' });
        sells.push({
          side: 'sell',
          symbol,
          qty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: id,
        });
      }
      return sells;
    }

    // 5. Rank eligible candidates cross-sectionally; top 2 form the target book.
    interface Candidate {
      symbol: string;
      score: number;
    }
    const candidates: Candidate[] = [];
    for (const { symbol } of state.hello.symbols) {
      const data = series.get(symbol);
      if (!isEligible(data)) continue;
      if (reentryFlags.has(symbol) && !passesReentryGate(data)) continue;
      candidates.push({ symbol, score: data.score! });
    }
    candidates.sort((a, b) => b.score - a.score);
    const targetSymbols: string[] = [];
    const targetScore = new Map<string, number>();
    // Keep already-sized main holdings while they remain eligible, then fill open
    // slots from the cross-sectional ranking. A challenger replaces the weakest
    // target only when it clears a hysteresis margin, reducing rank churn/fees.
    for (const { symbol } of state.hello.symbols) {
      if (!mainHeld.has(symbol) || !state.positions.has(symbol)) continue;
      const data = series.get(symbol);
      if (!isEligible(data)) continue;
      if (targetSymbols.length >= MAX_HOLDINGS) break;
      targetSymbols.push(symbol);
      targetScore.set(symbol, data.score!);
    }
    for (const c of candidates) {
      if (targetSymbols.includes(c.symbol)) continue;
      if (targetSymbols.length < MAX_HOLDINGS) {
        targetSymbols.push(c.symbol);
        targetScore.set(c.symbol, c.score);
        continue;
      }
      let weakestIndex = 0;
      for (let i = 1; i < targetSymbols.length; i++) {
        if (targetScore.get(targetSymbols[i]!)! < targetScore.get(targetSymbols[weakestIndex]!)!) {
          weakestIndex = i;
        }
      }
      const weakest = targetSymbols[weakestIndex]!;
      if (c.score > targetScore.get(weakest)! * REPLACE_MARGIN) {
        targetScore.delete(weakest);
        targetSymbols[weakestIndex] = c.symbol;
        targetScore.set(c.symbol, c.score);
      }
    }
    const targetSet = new Set(targetSymbols);

    // 6. Decide exits for every held position (sells come first in the reply).
    const sellOrders: SellInput[] = [];
    const selling = new Set<string>();

    const addSell = (symbol: string, rawQty: bigint, kind: 'main' | 'pace'): void => {
      if (sellOrders.length >= maxOrders) return;
      const held = state.positions.get(symbol);
      if (held === undefined || held.qty <= 0n) return;
      let qty = rawQty > held.qty ? held.qty : rawQty;
      qty = shrinkSellQtyForImpact(state, symbol, qty);
      if (qty <= 0n) return;
      if (qty > held.qty) qty = held.qty;
      if (qty < held.qty && state.value(symbol, qty) < minNotional) return;
      const id = freshId('s');
      pendingOrders.set(id, { kind, symbol, side: 'sell' });
      sellOrders.push({
        side: 'sell',
        symbol,
        qty,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: id,
      });
      selling.add(symbol);
    };

    for (const { symbol } of state.hello.symbols) {
      const held = state.positions.get(symbol);
      if (held === undefined || held.qty <= 0n) continue;
      const close = closeOf(symbol);
      if (close === null) continue;
      const data = series.get(symbol);
      const peak = peaks.get(symbol);

      const value = state.value(symbol, held.qty);
      const hardStop = value * 100n <= held.cost * HARD_STOP_RATIO;
      const trailingStop =
        peak !== undefined && close * 100n <= peak * BigInt(TRAILING_STOP_RATIO);
      let trendExit = false;
      if (data !== undefined && data.fast.value !== null && data.slow.value !== null) {
        if (data.fast.value < data.slow.value) trendExit = true;
      }
      if (data !== undefined && data.mom4 !== null && data.mom4 < TREND_MOM4_EXIT) {
        trendExit = true;
      }
      if (data !== undefined && data.score !== null && data.score < 0) {
        trendExit = true;
      }
      const rankExit = !targetSet.has(symbol);

      if (hardStop || trailingStop || trendExit || rankExit) {
        if (hardStop || trailingStop) reentryFlags.add(symbol);
        addSell(symbol, held.qty, 'main');
      }
    }

    // 7. Build buys (sells never fund same-reply buys).
    const buyOrders: BuyInput[] = [];
    const plannedBuyBySymbol = new Map<string, bigint>();
    let cashLeft = state.cash;
    const minCash = (equity * CASH_FLOOR_BPS) / BPS;

    let investedValue = 0n;
    for (const [symbol, pos] of state.positions) {
      investedValue += state.value(symbol, pos.qty);
    }
    const maxTotalInvested = (equity * TARGET_EXPOSURE_BPS) / BPS;
    let exposureRoom =
      maxTotalInvested > investedValue ? maxTotalInvested - investedValue : 0n;

    const addBuy = (
      symbol: string,
      rawNotional: bigint,
      kind: 'main' | 'pace',
      useExposureRoom: boolean,
    ): bigint => {
      if (sellOrders.length + buyOrders.length >= maxOrders) return 0n;
      if (symbol === undefined || closeOf(symbol) === null) return 0n;
      let notional = rawNotional;
      if (notional <= 0n) return 0n;
      const planned = plannedBuyBySymbol.get(symbol) ?? 0n;
      let room = state.weightRoom(symbol) - planned;
      if (room < 0n) room = 0n;
      if (notional > room) notional = room;
      const spendCap = cashLeft > minCash ? cashLeft - minCash : 0n;
      if (notional > spendCap) notional = spendCap;
      if (useExposureRoom) {
        if (notional > exposureRoom) notional = exposureRoom;
      }
      if (notional <= 0n) return 0n;
      notional = shrinkBuyForImpact(state, symbol, notional);
      if (notional < minNotional) return 0n;
      if (notional > spendCap) return 0n;
      if (useExposureRoom && notional > exposureRoom) return 0n;
      const id = freshId('b');
      pendingOrders.set(id, { kind, symbol, side: 'buy' });
      buyOrders.push({
        side: 'buy',
        symbol,
        notional_quote_units: notional,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: id,
      });
      plannedBuyBySymbol.set(symbol, planned + notional);
      cashLeft -= notional;
      if (useExposureRoom) exposureRoom -= notional;
      return notional;
    };

    // Inverse-volatility weights for the target book, capped per symbol.
    const targetData = targetSymbols
      .map((symbol) => ({ symbol, data: series.get(symbol)! }))
      .filter((x) => x.data.vol !== null && x.data.vol > 0);
    let invSum = 0;
    const invVol = new Map<string, number>();
    for (const t of targetData) {
      const inv = 1 / t.data.vol!;
      invVol.set(t.symbol, inv);
      invSum += inv;
    }

    for (const symbol of targetSymbols) {
      const held = state.positions.get(symbol);
      if (held !== undefined && mainHeld.has(symbol)) continue;
      if (selling.has(symbol)) continue;
      if (reentryFlags.has(symbol)) {
        const data = series.get(symbol);
        if (!passesReentryGate(data)) continue;
      }
      const inv = invVol.get(symbol);
      if (inv === undefined || invSum <= 0) continue;
      const share = inv / invSum;
      const weightBps = Math.min(
        Number(MAX_SYMBOL_WEIGHT_BPS),
        Math.floor(Number(TARGET_EXPOSURE_BPS) * share),
      );
      if (weightBps <= 0) continue;
      let notional = (equity * BigInt(weightBps)) / BPS;
      if (held !== undefined && held.qty > 0n) {
        const heldValue = state.value(symbol, held.qty);
        notional = notional > heldValue ? notional - heldValue : 0n;
      }
      addBuy(symbol, notional, 'main', true);
    }

    // 8. Trade-count pacing: tiny high-liquidity rotations when behind schedule.
    const scoredIndex = state.seq - state.warmupBars;
    const pacingTarget = Math.ceil(
      (PACING_TARGET_TRADES * (scoredIndex + 1)) / PACING_WINDOW_BARS,
    );
    if (
      filledTrades < pacingTarget &&
      sellOrders.length + buyOrders.length < maxOrders
    ) {
      const liquid: { symbol: string; score: number }[] = [];
      for (const symbol of LIQUID_SYMBOLS) {
        if (closeOf(symbol) === null) continue;
        const data = series.get(symbol);
        const score = data !== undefined && data.score !== null ? data.score : 0;
        liquid.push({ symbol, score });
      }
      // Keep the configured liquid order for deterministic tie-breaking.
      if (liquid.length > 0) {
        let strongest = liquid[0]!;
        for (const item of liquid) {
          if (item.score > strongest.score) strongest = item;
        }
        const tinyNotional = (equity * PACING_NOTIONAL_BPS) / BPS;

        // Prefer rotating out of a weaker held liquid position.
        let weakestHeld: { symbol: string; score: number } | null = null;
        for (const item of liquid) {
          if (!state.positions.has(item.symbol)) continue;
          if (item.symbol === strongest.symbol) continue;
          if (weakestHeld === null || item.score < weakestHeld.score) weakestHeld = item;
        }
        let paced = false;
        if (weakestHeld !== null) {
          const held = state.positions.get(weakestHeld.symbol)!;
          const heldValue = state.value(weakestHeld.symbol, held.qty);
          if (heldValue > tinyNotional * 2n) {
            let qty = qtyForNotional(state, weakestHeld.symbol, tinyNotional);
            if (qty > 0n && qty < held.qty) {
              const before = sellOrders.length;
              addSell(weakestHeld.symbol, qty, 'pace');
              if (sellOrders.length > before) paced = true;
            }
          }
        }
        if (!paced && !reentryFlags.has(strongest.symbol) && tinyNotional >= minNotional) {
          const canOpen =
            state.positions.has(strongest.symbol) ||
            state.positions.size < caps.max_open_positions;
          if (canOpen) {
            const spent = addBuy(strongest.symbol, tinyNotional, 'pace', false);
            if (spent > 0n) paced = true;
          }
        }
        if (!paced && weakestHeld === null) {
          // Fallback: trim a tiny slice of any held liquid position.
          for (const item of liquid) {
            const held = state.positions.get(item.symbol);
            if (held === undefined || held.qty <= 0n) continue;
            const qty = qtyForNotional(state, item.symbol, tinyNotional);
            if (qty <= 0n) continue;
            const before = sellOrders.length;
            const sellQty = qty < held.qty ? qty : held.qty;
            addSell(item.symbol, sellQty, 'pace');
            if (sellOrders.length > before) {
              paced = true;
              break;
            }
          }
        }
      }
    }

    return [...sellOrders, ...buyOrders];
  },
});
