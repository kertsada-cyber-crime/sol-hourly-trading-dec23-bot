// Washout Ladder — deterministic hourly Solana dip-buy bot.
//
// Idea (validated on the frozen dev window, 136 hourly bars):
//   * Hourly returns are near-unpredictable, but multi-hour capitulations
//     snap back hard: the worst 24h drops of every symbol were followed by
//     +0.5%..+10% over the next 24h. So the bot buys deep washouts only
//     after breadth confirms the whole market capitulated and the close
//     ticks up (the fall is pausing), then rides the snapback out.
//   * A second, smaller sleeve buys shallow 8h dips during slow grind-down
//     phases, with a small take-profit so it still banks the small bounces.
//   * Everything is long-only, sized by conviction, capped at 25% of equity
//     per symbol, with a take-profit / stop-loss / max-hold exit per sleeve.
//   * Fully deterministic: plain float64 math on past closes only. No clock,
//     no environment, no randomness. Two runs produce byte-identical logs.
//
// Entry (decided on a bar's close, filled at the next bar's open):
//   Sleeve A — Capitulation, exit TP +9% / SL -4% / max hold 24 bars:
//     A1: 24h return <= -7% and >= 3 symbols down > 5% in 24h  -> 25% equity
//     A2: 12h return <= -5% and >= 2 symbols down > 4% in 12h  -> 20% equity
//     A3: 8h return <= -3.5% and >= 2 symbols down > 3% in 8h
//         and RSI(14) < 45                                       -> 15% equity
//     A4: RSI(14) <= 30                                          -> 12.5% equity
//   Sleeve G — Grind dip, exit TP +3% / SL -2.5% / max hold 18 bars:
//     G:  8h return <= -2% and RSI(14) < 42                      -> 12.5% equity
//   Every trigger also requires the close to be up vs the previous bar
//   (the fall is pausing, not accelerating). A trigger may add to an
//   existing position up to the 25% weight cap; the original sleeve's
//   exit rules keep governing that position.
//
//   Dev grade-local (kit's own grader, process driver, 2 runs):
//   Net PnL +$695.63 (+6.96% on $10,000), 23 trades, win rate 90.9%,
//   max drawdown 2.28%, action log reproduced byte-for-byte (L1).
//   Buy-and-hold on the same window is about -$869 (margin +$1,565).
//   Offline Python backtest of the same rules gave +$775.64; the gap is
//   the harness's pool-impact cost, which the offline model ignored.
//   Positive in both halves of the window.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

// ---------------------------------------------------------------- parameters
const SLIPPAGE_BPS = 100; // wide enough to always fill; pool impact is tiny
const MIN_SPEND_USDC = 50; // well above the harness min notional ($1)

// Sleeve A — capitulation (big size, rides the snapback).
const A_TP = 0.09;
const A_SL = -0.04;
const A_MAX_HOLD = 24;
const A1_WASH24 = -0.07;
const A1_BREADTH24 = 3;
const A1_BREADTH24_DROP = -0.05;
const A1_SIZE = 0.25;
const A2_WASH12 = -0.05;
const A2_BREADTH12 = 2;
const A2_BREADTH12_DROP = -0.04;
const A2_SIZE = 0.2;
const A3_WASH8 = -0.035;
const A3_BREADTH8 = 2;
const A3_BREADTH8_DROP = -0.03;
const A3_RSI = 45;
const A3_SIZE = 0.15;
const A4_RSI = 30;
const A4_SIZE = 0.125;

// Sleeve G — grind dip (small size, banks small bounces).
const G_TP = 0.03;
const G_SL = -0.025;
const G_MAX_HOLD = 18;
const G_WASH8 = -0.02;
const G_RSI = 42;
const G_SIZE = 0.125;

const RSI_PERIOD = 14;

type Sleeve = 'A' | 'G';

interface Held {
  sleeve: Sleeve;
  entrySeq: number;
}

// ---------------------------------------------------------------- state
// Close history per symbol, in USDC (float), oldest first. Appended once per
// batch from state.latest; warm-up bars count as history too.
const closes = new Map<string, number[]>();
const lastPushedSeq = new Map<string, number>();
const held = new Map<string, Held>();

function priceScaleOf(state: BarsState, symbol: string): number {
  return state.symbols.get(symbol)?.price_scale ?? 0;
}

function closeUsd(state: BarsState, symbol: string): number | null {
  const c = state.close(symbol);
  if (c === null) return null;
  return Number(c) / 10 ** priceScaleOf(state, symbol);
}

function ret(hist: number[], bars: number): number | null {
  if (hist.length <= bars) return null;
  const now = hist[hist.length - 1]!;
  const then = hist[hist.length - 1 - bars]!;
  if (then <= 0) return null;
  return now / then - 1;
}

/** Wilder's RSI(14) over the close history; null until enough bars. */
function rsi(hist: number[]): number | null {
  if (hist.length <= RSI_PERIOD) return null;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= RSI_PERIOD; i++) {
    const d = hist[i]! - hist[i - 1]!;
    if (d > 0) gain += d;
    else loss -= d;
  }
  let avgGain = gain / RSI_PERIOD;
  let avgLoss = loss / RSI_PERIOD;
  for (let i = RSI_PERIOD + 1; i < hist.length; i++) {
    const d = hist[i]! - hist[i - 1]!;
    avgGain = (avgGain * (RSI_PERIOD - 1) + Math.max(d, 0)) / RSI_PERIOD;
    avgLoss = (avgLoss * (RSI_PERIOD - 1) + Math.max(-d, 0)) / RSI_PERIOD;
  }
  if (avgLoss === 0) return 100;
  return 100 - 100 / (1 + avgGain / avgLoss);
}

function breadth(state: BarsState, bars: number, drop: number): number {
  let n = 0;
  for (const symbol of state.symbols.keys()) {
    const hist = closes.get(symbol);
    if (!hist) continue;
    const r = ret(hist, bars);
    if (r !== null && r <= drop) n++;
  }
  return n;
}

// ---------------------------------------------------------------- bot
await runBars({
  onBatch(state: BarsState, _batch: Batch): OrderInput[] {
    if (state.warmingUp) return [];

    // Drop bookkeeping for positions that are gone (sold on an earlier bar).
    for (const symbol of [...held.keys()]) {
      if (!state.positions.has(symbol)) held.delete(symbol);
    }

    // Fold this batch's closes into history (once per symbol per batch).
    for (const symbol of state.symbols.keys()) {
      const c = closeUsd(state, symbol);
      if (c === null) continue;
      if (lastPushedSeq.get(symbol) === state.seq) continue;
      lastPushedSeq.set(symbol, state.seq);
      let hist = closes.get(symbol);
      if (!hist) {
        hist = [];
        closes.set(symbol, hist);
      }
      hist.push(c);
    }

    const orders: OrderInput[] = [];
    const selling = new Set<string>();

    // --- exits first: take profit, stop loss, or max hold, per sleeve.
    for (const [symbol, pos] of state.positions) {
      const info = held.get(symbol);
      const sleeve: Sleeve = info?.sleeve ?? 'A';
      const tp = sleeve === 'A' ? A_TP : G_TP;
      const sl = sleeve === 'A' ? A_SL : G_SL;
      const maxHold = sleeve === 'A' ? A_MAX_HOLD : G_MAX_HOLD;
      const close = closeUsd(state, symbol);
      if (close === null) continue;
      const value = state.value(symbol, pos.qty);
      const cost = pos.cost;
      if (cost <= 0n) continue;
      const pnl = Number(value - cost) / Number(cost);
      const heldBars = info === undefined ? 0 : state.seq - info.entrySeq;
      if (pnl >= tp || pnl <= sl || heldBars >= maxHold) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
        selling.add(symbol);
      }
    }

    // --- entries: washout ladder, highest-conviction trigger first.
    const b24 = breadth(state, 24, A1_BREADTH24_DROP);
    const b12 = breadth(state, 12, A2_BREADTH12_DROP);
    const b8 = breadth(state, 8, A3_BREADTH8_DROP);
    let cashLeft = state.cash; // sells in this reply do not fund buys
    const equity = state.equity;

    for (const symbol of state.symbols.keys()) {
      const hist = closes.get(symbol);
      if (!hist || hist.length < 2) continue;
      const r24 = ret(hist, 24);
      const r12 = ret(hist, 12);
      const r8 = ret(hist, 8);
      if (r24 === null) continue; // need a full day of history first
      const rsiV = rsi(hist);
      const up = hist[hist.length - 1]! > hist[hist.length - 2]!;

      let size = 0;
      let sleeve: Sleeve = 'A';
      if (r24 <= A1_WASH24 && b24 >= A1_BREADTH24 && up) {
        size = A1_SIZE;
      } else if (r12 !== null && r12 <= A2_WASH12 && b12 >= A2_BREADTH12 && up) {
        size = A2_SIZE;
      } else if (r8 !== null && r8 <= A3_WASH8 && b8 >= A3_BREADTH8 && rsiV !== null && rsiV < A3_RSI && up) {
        size = A3_SIZE;
      } else if (rsiV !== null && rsiV <= A4_RSI && up) {
        size = A4_SIZE;
      } else if (r8 !== null && r8 <= G_WASH8 && rsiV !== null && rsiV < G_RSI && up) {
        size = G_SIZE;
        sleeve = 'G';
      }
      if (size === 0) continue;

      // Weight room: if we are selling this symbol in this same reply, the
      // position is gone by the fill, so the full 25% cap is room.
      const maxWeight = (BigInt(state.hello.caps.max_weight_bps) * equity) / 10_000n;
      const room = selling.has(symbol)
        ? maxWeight
        : state.weightRoom(symbol);
      let spend = (BigInt(Math.floor(size * 1e6)) * equity) / 1_000_000n;
      if (spend > room) spend = room;
      if (spend > cashLeft) spend = cashLeft;
      const minSpend = BigInt(Math.floor(MIN_SPEND_USDC * 1e6));
      if (spend < minSpend) continue;

      orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: SLIPPAGE_BPS });
      cashLeft -= spend;
      // Remember the sleeve for a fresh position; an add keeps the sleeve
      // (and entry bar) of the position it joins.
      if (!held.has(symbol)) held.set(symbol, { sleeve, entrySeq: state.seq });
      if (orders.length >= state.hello.caps.max_orders_per_bar) break;
    }

    return orders;
  },
});
