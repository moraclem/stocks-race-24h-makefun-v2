// Momentum Leg Rider — a causal cross-asset momentum rotation bot for the
// stocks-race-24h bounty (agent-fun/bars-replay/v1).
//
// The lever, in words: ride a directed momentum leg, in stages, and let the
// exits do the work. Entries buy strength (a strong, efficient 60-minute
// move with the 240-minute trend behind it), add to the position while the
// move continues, and take profits in three stages (+1.2% / +2.0% / +2.5%).
// The trailing stop ratchets tighter (0.6%) once a leg is more than 1% in
// profit, so a leg that turns is banked instead of given back. Fresh entries
// are vetoed while ANY asset's 240-minute return is below -0.1%: a lone
// bounce inside a falling market is not a leg. No shorts, no leverage, no
// clock, no environment, no randomness — every decision is a pure function
// of the bars seen so far, so two runs produce byte-identical action logs.
//
// Sizing: first tranche 20% of equity, up to two adds of 15% each (max 50%
// of equity per position, the cap), at most 3 names. A buy is skipped when
// the cash it needs is not there, and the buys of one reply never exceed
// the cash held when the reply is decided.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

// --- tunables (chosen by backtesting the frozen dev window + held-out slices) ---
const EMA_TREND = 120; // trend EMA length, in bars
const MIN_BARS = 240; // bars of history before the first entry
const ENTRY_R60 = 0.004; // min 60-min return to enter
const ENTRY_R30_MIN = 0.002; // min 30-min return to enter (floor)
const ENTRY_R30_VOL_MULT = 1.0; // 30-min return must also clear 1x its own stdev
const EFF_MIN = 0.1; // min 60-bar efficiency (|net| / path) to enter
const MIN_R240 = 0.0; // min 240-min return to enter
const MIN_WORST_R240 = -0.001; // veto: no entry while any asset's r240 is below this
const FIRST_FRAC_BPS = 2000; // first tranche, bps of equity
const ADD_FRAC_BPS = 1500; // each add, bps of equity
const MAX_ADDS = 2;
const ADD_GAP = 10; // bars between adds
const ADD_R30 = 0.002; // min 30-min return to add
const MAX_NAMES = 3;
const COOLDOWN = 15; // bars after a full exit before re-entering the name
const TRAIL_BPS = 120; // trailing stop from the peak, bps
const TIGHTEN_RET_BPS = 100; // once a leg is this far in profit, tighten the trail
const TRAIL_TIGHT_BPS = 60; // tightened trailing stop, bps
const HARD_STOP_BPS = 200; // hard stop from the average entry, bps
const TARGET1_BPS = 120; // staged profit targets, bps of return
const TARGET2_BPS = 200;
const TARGET3_BPS = 250;
const MAX_SLIPPAGE_BPS = 1000;
const MIN_BUY_USDC = 5_000_000n; // $5, in quote units (6 decimals)

const BPS = 10_000;

interface Leg {
  qty: bigint; // raw units held
  cost: bigint; // quote units spent (fees included)
  peak: number; // highest close since entry, USD
  adds: number;
  lastAdd: number;
  t1: boolean;
  t2: boolean;
  t3: boolean;
}

const closes = new Map<string, number[]>(); // per-symbol closes in USD
const ema = new Map<string, number>(); // per-symbol EMA(120) in USD
const legs = new Map<string, Leg>();
const coolUntil = new Map<string, number>();
let seq = -1;

function usd(barCloseRaw: bigint): number {
  return Number(barCloseRaw) / 1e7;
}

function retAt(symbol: string, back: number): number {
  const h = closes.get(symbol)!;
  const i = h.length - 1;
  if (i < back) return 0;
  const now = h[i];
  const then = h[i - back];
  return then === 0 ? 0 : now / then - 1;
}

function efficiency60(symbol: string): number {
  const h = closes.get(symbol)!;
  const i = h.length - 1;
  if (i < 60) return 0;
  let path = 0;
  for (let j = i - 59; j <= i; j++) path += Math.abs(h[j] - h[j - 1]);
  if (path === 0) return 0;
  return Math.abs(h[i] - h[i - 60]) / path;
}

/** Stdev of the trailing 30-minute log returns (8 samples, 30 bars apart). */
function sig30(symbol: string): number {
  const h = closes.get(symbol)!;
  const i = h.length - 1;
  if (i < 240) return 0.005;
  const rs: number[] = [];
  for (let j = i - 210; j <= i; j += 30) rs.push(Math.log(h[j] / h[j - 30]));
  const m = rs.reduce((a, b) => a + b, 0) / rs.length;
  const v = rs.reduce((a, b) => a + (b - m) * (b - m), 0) / rs.length;
  return Math.sqrt(v);
}

await runBars({
  onHello(state: BarsState) {
    for (const { symbol } of state.hello.symbols) {
      closes.set(symbol, []);
      ema.set(symbol, 0);
    }
  },

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    seq = batch.seq;
    // Record this batch's closes and trend EMAs (only for symbols that
    // actually have a bar in this batch — a missing bar is not a repeat).
    for (const b of batch.bars) {
      const price = usd(BigInt(b.c));
      const h = closes.get(b.symbol)!;
      h.push(price);
      const k = 2 / (EMA_TREND + 1);
      ema.set(b.symbol, h.length === 1 ? price : price * k + ema.get(b.symbol)! * (1 - k));
    }
    const i = seq; // bars are 1:1 with seq in this replay (no warm-up)

    // Fold this batch's fills into the leg book. Note: fill_bar / decided_bar
    // are millisecond bar times, not seqs — bar indices here are this batch's
    // seq, and the decided bar is the previous batch.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      const qty = BigInt(f.qty);
      if (f.side === 'buy') {
        const leg = legs.get(f.symbol);
        const notional = BigInt(f.notional_quote_units);
        if (leg === undefined) {
          const h = closes.get(f.symbol)!;
          const at = h[Math.max(0, h.length - 2)] ?? h[h.length - 1];
          legs.set(f.symbol, {
            qty,
            cost: notional,
            peak: at,
            adds: 0,
            lastAdd: seq,
            t1: false,
            t2: false,
            t3: false,
          });
        } else {
          leg.cost += notional;
          leg.qty += qty;
          leg.adds += 1;
          leg.lastAdd = seq;
        }
      } else {
        const leg = legs.get(f.symbol);
        if (leg === undefined) continue;
        const before = leg.qty;
        leg.qty -= qty;
        // Keep the average entry price unchanged across a partial sell:
        // scale the cost down in proportion to the quantity sold.
        if (before > 0n) leg.cost = (leg.cost * leg.qty) / before;
        if (leg.qty <= 0n) {
          legs.delete(f.symbol);
          coolUntil.set(f.symbol, seq + COOLDOWN);
        }
      }
    }

    if (i < MIN_BARS) return [];
    const orders: OrderInput[] = [];
    let spent = 0n; // buys of this reply, against the cash held now

    // --- exits ---
    for (const [symbol, leg] of [...legs]) {
      const h = closes.get(symbol)!;
      const c = h[h.length - 1];
      if (c > leg.peak) leg.peak = c;
      const entry = Number(leg.cost) / 1e6 / (Number(leg.qty) / 1e8); // USD per token
      const ret = entry === 0 ? 0 : c / entry - 1;
      const trailBps = ret * BPS > TIGHTEN_RET_BPS ? TRAIL_TIGHT_BPS : TRAIL_BPS;
      if (c < leg.peak * (1 - trailBps / BPS) || c < entry * (1 - HARD_STOP_BPS / BPS)) {
        orders.push({ side: 'sell', symbol, qty: leg.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      } else if (!leg.t1 && ret * BPS >= TARGET1_BPS) {
        const q = leg.qty / 3n;
        if (q > 0n) orders.push({ side: 'sell', symbol, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS });
        leg.t1 = true;
      } else if (leg.t1 && !leg.t2 && ret * BPS >= TARGET2_BPS) {
        const q = leg.qty / 2n;
        if (q > 0n) orders.push({ side: 'sell', symbol, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS });
        leg.t2 = true;
      } else if (leg.t2 && !leg.t3 && ret * BPS >= TARGET3_BPS) {
        const q = leg.qty / 2n;
        if (q > 0n) orders.push({ side: 'sell', symbol, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS });
        leg.t3 = true;
      }
    }
    const selling = new Set(orders.filter((o) => o.side === 'sell').map((o) => o.symbol));

    // --- entries / adds, ranked by 60-min return, strongest first ---
    const ranked = [...state.hello.symbols]
      .map(({ symbol }, idx) => ({ symbol, idx, r60: retAt(symbol, 60) }))
      .sort((a, b) => (b.r60 - a.r60 !== 0 ? b.r60 - a.r60 : a.idx - b.idx));
    const worstR240 = Math.min(...[...state.hello.symbols].map(({ symbol }) => retAt(symbol, 240)));
    const held = new Set(legs.keys());
    for (const { symbol, r60 } of ranked.slice(0, MAX_NAMES)) {
      if (worstR240 < MIN_WORST_R240) break;
      const h = closes.get(symbol)!;
      const c = h[h.length - 1];
      const leg = legs.get(symbol);
      if (leg !== undefined) {
        // Add to a leg while the move continues.
        if (leg.adds >= MAX_ADDS || i - leg.lastAdd < ADD_GAP) continue;
        if (selling.has(symbol)) continue;
        if (retAt(symbol, 30) < ADD_R30) continue;
        const room = (5000n * state.equity) / BigInt(BPS) - state.value(symbol, leg.qty);
        let usdBuy = (state.equity * BigInt(ADD_FRAC_BPS)) / BigInt(BPS);
        if (usdBuy > room) usdBuy = room;
        // Cash shortage skips the add outright (no scrap-sized add): a
        // tranche taken with whatever cash happens to be left is a leg
        // bought for the wrong reason.
        if (usdBuy > state.cash - spent) continue;
        if (usdBuy < MIN_BUY_USDC) continue;
        orders.push({ side: 'buy', symbol, notional_quote_units: usdBuy, max_slippage_bps: MAX_SLIPPAGE_BPS });
        spent += usdBuy;
        continue;
      }
      // Fresh entry.
      if (held.size >= MAX_NAMES) continue;
      if ((coolUntil.get(symbol) ?? -1) > i) continue;
      if (r60 < ENTRY_R60) continue;
      if (c < ema.get(symbol)!) continue;
      if (retAt(symbol, 240) < MIN_R240) continue;
      if (efficiency60(symbol) < EFF_MIN) continue;
      if (retAt(symbol, 30) < Math.max(ENTRY_R30_MIN, ENTRY_R30_VOL_MULT * sig30(symbol))) continue;
      let usdBuy = (state.equity * BigInt(FIRST_FRAC_BPS)) / BigInt(BPS);
      const cap = (5000n * state.equity) / BigInt(BPS);
      if (usdBuy > cap) usdBuy = cap;
      // Cash shortage skips the entry outright (no scrap-sized entry).
      if (usdBuy > state.cash - spent) continue;
      if (usdBuy < MIN_BUY_USDC) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: usdBuy, max_slippage_bps: MAX_SLIPPAGE_BPS });
      spent += usdBuy;
      held.add(symbol);
    }
    return orders.slice(0, 16);
  },
});
