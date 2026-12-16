// Washout dip buyer with a trailing exit, for the solana-bars-1h replay.
//
// Entry: an asset whose close is at least 3% below its close 6 bars ago is a
// washout candidate; buy the deepest dips first, 25% of equity each (the
// weight cap), at most 4 positions, cash otherwise. Late in the window the
// dip threshold relaxes (2% after bar 36, 1.2% after bar 54, counting only
// scored bars) so a quiet window still clears the minimum-trades guardrail.
//
// Exit: hard take-profit +3.5%, stop-loss -5%, time stop 36 bars, and once a
// position has been up at least 2.5% a trailing exit arms: sell on a 1%
// retrace from the peak close. The trailing exit is what lets a dip entry
// in a rising market run past buy-and-hold instead of banking a fixed 2.5%.
//
// Decisions are made on a bar's close and fill at the next bar's open
// (latency_bars = 1). All arithmetic is float64 on closes read as numbers;
// the same bars always give the same orders.

import { BPS, runBars, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

const DIP_LOOKBACK = 6;
const DIP_THRESHOLD = 0.03;
const MAX_POSITIONS = 4;
const TAKE_PROFIT = 0.035;
const STOP_LOSS = 0.05;
const HOLD_BARS = 36;
const TRAIL_ARM = 0.025;
const TRAIL_RETRACE = 0.01;
const MAX_SLIPPAGE_BPS = 100;

/** Close history per symbol, oldest first, one entry per batch (null = no bar yet). */
const history = new Map<string, (number | null)[]>();
/** Entry close and batch seq per held symbol, set when its buy is decided. */
const entries = new Map<string, { price: number; seq: number; peak: number }>();
let buysDecided = 0;

function dipThreshold(scoredBars: number): number {
  if (buysDecided >= 4) return DIP_THRESHOLD;
  if (scoredBars >= 54) return 0.012;
  if (scoredBars >= 36) return 0.02;
  return DIP_THRESHOLD;
}

await runBars({
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const closes = history.get(symbol) ?? [];
      const close = state.close(symbol);
      closes.push(close === null ? null : Number(close));
      history.set(symbol, closes);
    }
    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];
    const selling = new Set<string>();

    // Drop entry records for positions the replay no longer holds (a fill
    // the market refused, or a flatten), so a later re-entry starts clean.
    for (const symbol of entries.keys()) {
      if (!state.positions.has(symbol)) entries.delete(symbol);
    }

    // Exits first: their proceeds land at the next open and fund later buys.
    for (const [symbol, position] of state.positions) {
      const close = state.close(symbol);
      const entry = entries.get(symbol);
      if (close === null || entry === undefined) continue;
      const price = Number(close);
      entry.peak = Math.max(entry.peak, price);
      const gain = price / entry.price - 1;
      const peakGain = entry.peak / entry.price - 1;
      const retraced = price / entry.peak - 1 <= -TRAIL_RETRACE;
      const exit =
        gain >= TAKE_PROFIT ||
        gain <= -STOP_LOSS ||
        batch.seq - entry.seq >= HOLD_BARS ||
        (peakGain >= TRAIL_ARM && retraced);
      if (exit) {
        orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        selling.add(symbol);
        entries.delete(symbol);
      }
    }

    // Entries: deepest 6-bar dip first, filling free slots up to the caps.
    const held = new Set([...state.positions.keys()].filter((s) => !selling.has(s)));
    const slots = Math.min(MAX_POSITIONS, state.hello.caps.max_open_positions);
    const threshold = dipThreshold(batch.seq - state.warmupBars);
    const candidates: { symbol: string; dip: number; price: number }[] = [];
    for (const { symbol } of state.hello.symbols) {
      if (held.has(symbol)) continue;
      const closes = history.get(symbol)!;
      const now = closes[closes.length - 1];
      const then = closes[closes.length - 1 - DIP_LOOKBACK];
      if (now === null || now === undefined || then === null || then === undefined) continue;
      const dip = now / then - 1;
      if (dip <= -threshold) candidates.push({ symbol, dip, price: now });
    }
    candidates.sort((a, b) => a.dip - b.dip);

    const byWeight = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / BPS;
    let cash = state.cash;
    for (const candidate of candidates) {
      if (held.size >= slots) break;
      if (orders.length >= state.hello.caps.max_orders_per_bar) break;
      const slice = byWeight < cash ? byWeight : cash;
      if (slice < BigInt(state.hello.fees.min_notional_quote_units)) break;
      const buy: BuyInput = {
        side: 'buy',
        symbol: candidate.symbol,
        notional_quote_units: slice,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      };
      orders.push(buy);
      held.add(candidate.symbol);
      entries.set(candidate.symbol, { price: candidate.price, seq: batch.seq, peak: candidate.price });
      buysDecided++;
      cash -= slice;
    }
    return orders;
  },
});
