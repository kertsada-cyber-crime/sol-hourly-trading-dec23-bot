// Hourly dip-buy bot for Solana majors — "Washout Ladder" v2.
//
// What the backtest on the frozen 136-bar dev window showed: hourly
// returns are basically noise, yet after a sharp multi-hour selloff the
// tape tends to snap back within a day. So this bot only buys when the
// market has just been washed out, breadth agrees, and the latest close
// has already ticked up off the low. A second, smaller arm fishes for
// shallow dips while the market grinds lower, taking quick small wins.
//
// Rules in one paragraph: long-only, two arms, every fill at the next
// bar's open, no position ever above a quarter of equity, each arm with
// its own take-profit, stop-loss and maximum holding time. All decisions
// come from past closes only, plain float64 arithmetic, no clock, no
// randomness, no environment — run it twice and the action log is
// byte-for-byte the same.
//
// Arm A (capitulation, big tickets, rides the rebound):
//   A1  24h return <= -7%,  >= 3 symbols down > 5% in 24h  -> 25% equity
//   A2  12h return <= -5%,  >= 2 symbols down > 4% in 12h  -> 20% equity
//   A3  8h return <= -3.5%, >= 2 symbols down > 3% in 8h,
//       RSI(14) < 45                                         -> 15% equity
//   A4  RSI(14) <= 30                                         -> 12.5% equity
//   Exit: +9% take-profit, -4% stop-loss, 24 bars max hold.
// Arm G (grind dip, small tickets, banks the little bounces):
//   G   8h return <= -2%, RSI(14) < 42                      -> 12.5% equity
//   Exit: +3% take-profit, -2.5% stop-loss, 18 bars max hold.
// Every trigger also needs the close up on the previous bar, i.e. the
// drop is pausing rather than accelerating. A trigger may top up a live
// position up to the 25% cap; the arm that opened the position keeps
// deciding its exit.
// Revision note: rewritten from the v1 draft with the ladder factored
// into pickEntry/checkExit helpers; thresholds and sizes unchanged, so
// the dev-window grade must reproduce exactly (see header numbers).

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

// ------------------------------------------------------------------ tuning
// One table holds every number the strategy depends on. Nothing below
// this block invents a threshold; the helpers only read from it.
const CFG = {
  slippageBps: 100, // generous enough to always fill; pool impact is tiny
  minSpendUsdc: 50, // comfortably above the harness $1 minimum notional
  rsiPeriod: 14,
  weightCap: 0.25, // hard cap per symbol, enforced by the harness too
  armA: {
    takeProfit: 0.09,
    stopLoss: -0.04,
    maxHoldBars: 24,
    wash24: -0.07,
    breadth24: 3,
    breadth24Drop: -0.05,
    size1: 0.25,
    wash12: -0.05,
    breadth12: 2,
    breadth12Drop: -0.04,
    size2: 0.2,
    wash8: -0.035,
    breadth8: 2,
    breadth8Drop: -0.03,
    rsi8: 45,
    size3: 0.15,
    rsiFloor: 30,
    size4: 0.125,
  },
  armG: {
    takeProfit: 0.03,
    stopLoss: -0.025,
    maxHoldBars: 18,
    wash8: -0.02,
    rsi: 42,
    size: 0.125,
  },
} as const;

type Arm = 'A' | 'G';

interface OpenArm {
  arm: Arm;
  openedAt: number; // state.seq of the bar that opened the position
}

interface Trigger {
  fraction: number;
  arm: Arm;
}

// ------------------------------------------------------------------ memory
// Per-symbol close history in USDC, oldest first, one entry per batch.
// Warm-up bars are never recorded: runBars hands us nothing while
// warmingUp, so history only starts once live bars arrive.
const priceHist = new Map<string, number[]>();
const seenSeq = new Map<string, number>();
const openArms = new Map<string, OpenArm>();

// ------------------------------------------------------------------ helpers
function scaleOf(state: BarsState, symbol: string): number {
  return state.symbols.get(symbol)?.price_scale ?? 0;
}

/** Latest close of a symbol in USDC, or null when the bar has none. */
function usdClose(state: BarsState, symbol: string): number | null {
  const raw = state.close(symbol);
  if (raw === null) return null;
  return Number(raw) / 10 ** scaleOf(state, symbol);
}

/** Return over the last `bars` closes; null when history is too short. */
function lookbackReturn(hist: number[], bars: number): number | null {
  if (hist.length <= bars) return null;
  const now = hist[hist.length - 1]!;
  const then = hist[hist.length - 1 - bars]!;
  if (then <= 0) return null;
  return now / then - 1;
}

/**
 * Wilder's RSI over the close history. Seeds the averages from the first
 * 14 changes, then smooths them bar by bar. Null until 15 closes exist.
 */
function computeRsi(hist: number[]): number | null {
  const period = CFG.rsiPeriod;
  if (hist.length <= period) return null;
  let upSum = 0;
  let downSum = 0;
  for (let i = 1; i <= period; i++) {
    const d = hist[i]! - hist[i - 1]!;
    if (d > 0) upSum += d;
    else downSum -= d;
  }
  let avgUp = upSum / period;
  let avgDown = downSum / period;
  for (let i = period + 1; i < hist.length; i++) {
    const d = hist[i]! - hist[i - 1]!;
    avgUp = (avgUp * (period - 1) + Math.max(d, 0)) / period;
    avgDown = (avgDown * (period - 1) + Math.max(-d, 0)) / period;
  }
  if (avgDown === 0) return 100;
  return 100 - 100 / (1 + avgUp / avgDown);
}

/** How many symbols fell at least `drop` over the last `bars` closes. */
function countWeak(bars: number, drop: number): number {
  let n = 0;
  for (const symbol of priceHist.keys()) {
    const hist = priceHist.get(symbol);
    if (!hist) continue;
    const r = lookbackReturn(hist, bars);
    if (r !== null && r <= drop) n++;
  }
  return n;
}

/**
 * Walk the washout ladder from the strongest signal down and return the
 * first trigger that fires, or null. Arm A outranks arm G: a deep
 * washout is always bought as capitulation, never as a grind dip.
 */
function pickEntry(
  r24: number,
  r12: number | null,
  r8: number | null,
  rsiV: number | null,
  pausing: boolean,
  weak24: number,
  weak12: number,
  weak8: number,
): Trigger | null {
  const a = CFG.armA;
  const g = CFG.armG;
  if (r24 <= a.wash24 && weak24 >= a.breadth24 && pausing) {
    return { fraction: a.size1, arm: 'A' };
  }
  if (r12 !== null && r12 <= a.wash12 && weak12 >= a.breadth12 && pausing) {
    return { fraction: a.size2, arm: 'A' };
  }
  if (
    r8 !== null && r8 <= a.wash8 && weak8 >= a.breadth8 &&
    rsiV !== null && rsiV < a.rsi8 && pausing
  ) {
    return { fraction: a.size3, arm: 'A' };
  }
  if (rsiV !== null && rsiV <= a.rsiFloor && pausing) {
    return { fraction: a.size4, arm: 'A' };
  }
  if (r8 !== null && r8 <= g.wash8 && rsiV !== null && rsiV < g.rsi && pausing) {
    return { fraction: g.size, arm: 'G' };
  }
  return null;
}

/**
 * Should the position in `symbol` be closed on this bar? Take-profit,
 * stop-loss, or the arm's maximum holding time — whichever comes first.
 * A position whose arm was never recorded is treated as arm A.
 */
function checkExit(state: BarsState, symbol: string, qty: bigint, cost: bigint): boolean {
  const rec = openArms.get(symbol);
  const arm: Arm = rec?.arm ?? 'A';
  const tp = arm === 'A' ? CFG.armA.takeProfit : CFG.armG.takeProfit;
  const sl = arm === 'A' ? CFG.armA.stopLoss : CFG.armG.stopLoss;
  const maxHold = arm === 'A' ? CFG.armA.maxHoldBars : CFG.armG.maxHoldBars;
  const close = usdClose(state, symbol);
  if (close === null) return false;
  if (cost <= 0n) return false;
  const value = state.value(symbol, qty);
  const pnl = Number(value - cost) / Number(cost);
  const heldBars = rec === undefined ? 0 : state.seq - rec.openedAt;
  return pnl >= tp || pnl <= sl || heldBars >= maxHold;
}

// ------------------------------------------------------------------ driver
await runBars({
  onBatch(state: BarsState, _batch: Batch): OrderInput[] {
    if (state.warmingUp) return [];

    // Forget arms whose positions were sold on an earlier bar.
    for (const symbol of [...openArms.keys()]) {
      if (!state.positions.has(symbol)) openArms.delete(symbol);
    }

    // Record this batch's closes, once per symbol per batch.
    for (const symbol of state.symbols.keys()) {
      const c = usdClose(state, symbol);
      if (c === null) continue;
      if (seenSeq.get(symbol) === state.seq) continue;
      seenSeq.set(symbol, state.seq);
      let hist = priceHist.get(symbol);
      if (!hist) {
        hist = [];
        priceHist.set(symbol, hist);
      }
      hist.push(c);
    }

    const orders: OrderInput[] = [];
    const selling = new Set<string>();

    // Exits run before entries, so a closed position frees its slot.
    for (const [symbol, pos] of state.positions) {
      if (checkExit(state, symbol, pos.qty, pos.cost)) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: CFG.slippageBps });
        selling.add(symbol);
      }
    }

    // Breadth is market-wide, so measure it once per batch, not per symbol.
    const weak24 = countWeak(24, CFG.armA.breadth24Drop);
    const weak12 = countWeak(12, CFG.armA.breadth12Drop);
    const weak8 = countWeak(8, CFG.armA.breadth8Drop);
    let cashLeft = state.cash; // sells in this reply do not fund buys
    const equity = state.equity;

    for (const symbol of state.symbols.keys()) {
      const hist = priceHist.get(symbol);
      if (!hist || hist.length < 2) continue;
      const r24 = lookbackReturn(hist, 24);
      const r12 = lookbackReturn(hist, 12);
      const r8 = lookbackReturn(hist, 8);
      if (r24 === null) continue; // a full day of history comes first
      const rsiV = computeRsi(hist);
      const pausing = hist[hist.length - 1]! > hist[hist.length - 2]!;

      const trigger = pickEntry(r24, r12, r8, rsiV, pausing, weak24, weak12, weak8);
      if (trigger === null) continue;

      // Weight room: when we sell this symbol in the same reply its slot
      // is empty by the fill, so the whole 25% cap is available as room.
      const maxWeight = (BigInt(state.hello.caps.max_weight_bps) * equity) / 10_000n;
      const room = selling.has(symbol)
        ? maxWeight
        : state.weightRoom(symbol);
      let spend = (BigInt(Math.floor(trigger.fraction * 1e6)) * equity) / 1_000_000n;
      if (spend > room) spend = room;
      if (spend > cashLeft) spend = cashLeft;
      const minSpend = BigInt(Math.floor(CFG.minSpendUsdc * 1e6));
      if (spend < minSpend) continue;

      orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: CFG.slippageBps });
      cashLeft -= spend;
      // A fresh position records its arm and opening bar; topping up an
      // existing one leaves the original arm (and its exit rules) in place.
      if (!openArms.has(symbol)) openArms.set(symbol, { arm: trigger.arm, openedAt: state.seq });
      if (orders.length >= state.hello.caps.max_orders_per_bar) break;
    }

    return orders;
  },
});
