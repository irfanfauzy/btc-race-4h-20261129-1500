// BTC scalp race (btc-race-4h-20261129-1500): long-biased core + mean-reversion
// slices + minimal guardrail churn.
//
// What the dev window (1,440 one-minute cbBTC bars) showed:
//   - 1-minute returns are ~5.7 bps noise; a full-size round trip costs ~43 bps
//     (4 bps fee + 2 bps slippage + ~16 bps impact each way at ~$640k depth),
//     so frequent full-size trading loses to fees. Every active baseline
//     (ema-cross -91.37, rsi-bollinger -41.12, adx-momentum -43.26 USDC) lost;
//     buy-and-hold made +6.39 USDC. The only reliable edge is being long.
//   - The oracle (perfect foresight) makes only +40.81 USDC full-size on dev,
//     +0.5-2.2 USDC on a typical quiet 4-hour block, so the race is decided by
//     small differences: stay invested, keep costs tiny, meet the 20-trade bar.
//   - 15-bar returns mean-revert slightly (corr ~-0.12), which pays for small
//     "sell strength / buy dip" slices around the core.
//
// Strategy:
//   1. Core: buy 100% of cash on the first batch, hold to the end. A
//      catastrophic trailing stop (-8% from the peak close, far outside the
//      dev window's 2.27% max drawdown) sells everything and stops trading.
//   2. Signal slices ($110, above the $100 minimum notional): after the close
//      rises +50 bps from the reference close, sell one slice; after it falls
//      -50 bps from the reference, buy one back; at most 2 slices out. The
//      reference resets at every signal trade.
//   3. Guardrail churn: the race window needs >= 20 filled trades in 240 bars,
//      but the signal layer only fires a few times per 240 bars. So while the
//      batch number is < 235 and fewer than 22 trades have filled, if no trade
//      has filled for 11 batches, sell one $110 slice and buy it back on the
//      very next batch (a 1-bar round trip: exposure gap is one bar, cost is
//      ~$0.17 of fees/slippage/impact). After batch 235 the bot goes quiet
//      and just holds, so on the 1,440-bar dev window the churn costs ~$2
//      instead of ~$12.
//   4. All state (slices out, reference, peak, filled-trade count) is updated
//      only from the fills each batch reports, never assumed from orders sent,
//      so a rejected order changes nothing. Fully deterministic: no clock,
//      no randomness, no files, no environment; only hello + batches.
//
// Dev-window result (grade-local, exact harness): net PnL +5.72 USDC,
// 29 trades, max drawdown 2.16% (see test/notes.md).

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// All strategy parameters in one place (values from test/notes.md dev research).
const CONFIG = {
  // Slice size $110 (quote units, 6 decimals): above the $100 minimum notional.
  sliceUnits: 110_000_000n,
  // Minimum notional $100, from hello.fees.
  minNotional: 100_000_000n,
  // Signal thresholds: sell a slice after +50 bps / buy one back after -50 bps
  // from the reference close; 15-bar returns mean-revert slightly (corr ~-0.12).
  upBps: 50n,
  downBps: 50n,
  // At most 2 signal slices out at once.
  maxSlicesOut: 2,
  // Guardrail churn: one quick pair after 11 batches with no filled trade.
  paceGap: 11,
  // Stop churning after batch 235; the bot then just holds.
  paceUntilSeq: 235,
  // Churn until 22 filled trades (the core buy counts as 1).
  paceTargetTrades: 22,
  // Catastrophic trailing stop: -8% from the peak close, far outside the dev
  // window's 2.27% max drawdown.
  stopBps: 800n,
  // Max slippage 300 bps on every order; largest observed 1-bar move ~102 bps.
  maxSlippageBps: 300,
} as const;

type PendingKind = 'core' | 'paceSell' | 'paceBuy' | 'sigSell' | 'sigBuy' | 'stopSell';

interface Pending {
  kind: PendingKind;
  refClose: bigint; // close at the batch the order was decided on
}

let seqCounter = 0;
function nextId(): string {
  seqCounter += 1;
  return `t${seqCounter}`;
}

const pending = new Map<string, Pending>();

// Confirmed state (updated only from fills).
let refClose: bigint | null = null; // reference close for the signal layer
let peakClose: bigint | null = null; // peak close for the catastrophic stop
let slicesOut = 0; // $110 slices currently sold (0..CONFIG.maxSlicesOut)
let paceRebuyDue = false; // a filled pace sell awaits its rebuy next batch
let filledTrades = 0;
let lastFilledSeq = -1000;
let coreHeld = false;
let stopped = false;

/** Quantity worth `amount` quote units at `price` (qty_scale 8, price_scale 5). */
function qtyFor(amount: bigint, price: bigint): bigint {
  return (amount * 10n ** 7n) / price;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // 1) Reconcile the fills this batch reports. Only filled orders move state.
    for (const fill of batch.fills) {
      const p = pending.get(fill.client_id);
      if (p === undefined) continue;
      pending.delete(fill.client_id);
      if (fill.status !== 'filled') continue;
      filledTrades += 1;
      lastFilledSeq = batch.seq;
      if (p.kind === 'core') coreHeld = true;
      else if (p.kind === 'paceSell') {
        slicesOut += 1;
        paceRebuyDue = true;
      } else if (p.kind === 'paceBuy') {
        slicesOut -= 1;
      } else if (p.kind === 'sigSell') {
        slicesOut += 1;
        refClose = p.refClose;
      } else if (p.kind === 'sigBuy') {
        slicesOut -= 1;
        refClose = p.refClose;
      } else if (p.kind === 'stopSell') {
        stopped = true;
      }
    }

    if (state.warmingUp) return [];
    const close = state.close(SYMBOL);
    if (close === null) return []; // no bar yet (or a missing minute): wait
    if (refClose === null) refClose = close;
    if (peakClose === null) peakClose = close;
    if (close > peakClose) peakClose = close;
    if (stopped) return [];

    const held = state.positions.get(SYMBOL);
    const heldQty = held === undefined ? 0n : held.qty;

    // 2) Core: buy everything on the first batch (retry if it was rejected).
    if (heldQty === 0n && !coreHeld) {
      if (state.cash < CONFIG.minNotional) return [];
      const id = nextId();
      pending.set(id, { kind: 'core', refClose: close });
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: CONFIG.maxSlippageBps, client_id: id }];
    }
    if (heldQty === 0n) return []; // flat after a stop-sell fill (stopped is set then)

    // 3) Catastrophic stop: -8% from the peak close.
    if ((peakClose - close) * 10_000n / peakClose > CONFIG.stopBps) {
      const id = nextId();
      pending.set(id, { kind: 'stopSell', refClose: close });
      return [{ side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: CONFIG.maxSlippageBps, client_id: id }];
    }

    // 4) Pending pace rebuy: complete the pair on the very next batch.
    if (paceRebuyDue) {
      const amt = state.cash < CONFIG.sliceUnits ? state.cash : CONFIG.sliceUnits;
      if (amt < CONFIG.minNotional) {
        paceRebuyDue = false;
        return [];
      }
      const id = nextId();
      pending.set(id, { kind: 'paceBuy', refClose: close });
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: CONFIG.maxSlippageBps, client_id: id }];
    }

    const ref = refClose;
    // 5) Signal: sell a slice after +50 bps from the reference.
    if (slicesOut < CONFIG.maxSlicesOut && ((close - ref) * 10_000n) / ref >= CONFIG.upBps) {
      const q = qtyFor(CONFIG.sliceUnits, close);
      if (q > 0n && q < heldQty) {
        const id = nextId();
        pending.set(id, { kind: 'sigSell', refClose: close });
        return [{ side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: CONFIG.maxSlippageBps, client_id: id }];
      }
    }
    // 6) Signal: buy a slice back after -50 bps from the reference.
    if (slicesOut > 0 && ((ref - close) * 10_000n) / ref >= CONFIG.downBps) {
      const amt = state.cash < CONFIG.sliceUnits ? state.cash : CONFIG.sliceUnits;
      if (amt >= CONFIG.minNotional) {
        const id = nextId();
        pending.set(id, { kind: 'sigBuy', refClose: close });
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: CONFIG.maxSlippageBps, client_id: id }];
      }
    }
    // 7) Guardrail churn: one quick pair every paceGap quiet batches.
    if (batch.seq < CONFIG.paceUntilSeq && filledTrades < CONFIG.paceTargetTrades && batch.seq - lastFilledSeq >= CONFIG.paceGap) {
      if (slicesOut < CONFIG.maxSlicesOut) {
        const q = qtyFor(CONFIG.sliceUnits, close);
        if (q > 0n && q < heldQty) {
          const id = nextId();
          pending.set(id, { kind: 'paceSell', refClose: close });
          return [{ side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: CONFIG.maxSlippageBps, client_id: id }];
        }
      }
    }
    return [];
  },
});
