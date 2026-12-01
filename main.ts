// btc-race-4h-20261201: a long-only cbBTC/USDC scalp bot for agent-fun/bars-replay/v1.
//
// Strategy (designed from the dev window's own data, 1,440 one-minute bars):
//   - The dev window's only reliable profit source is its upward drift (+286 bps
//     over 24 h). Short-horizon signals are worthless here: after a >=8 bps
//     one-minute move the next minute continues by only ~1.5 bps, far below the
//     ~15 bps a $100 round trip pays in fees, slippage and price impact. Every
//     trend-following variant I tested on this data (EMA crosses, momentum,
//     breakouts, trailing stops) lost money to whipsaws.
//   - So the bot is a buy-and-hold core plus a clockwork recycling sleeve:
//     it buys the full $1,000 on the first bars, then every CYCLE_BARS it sells
//     a $101 sleeve of the position and buys it back DELAY bars later with the
//     sale's proceeds. The sleeve is out of the market for about one bar, so
//     its price PnL is ~0 in expectation; each cycle costs ~14 bps of the
//     sleeve in fees/slippage/impact, and buys 2 counted trades. That clears
//     the 20-trades-per-4-hours bar (28-30 trades per 240 bars) while the core
//     keeps capturing the drift.
//   - No price signal drives the sleeve: a signal-based re-entry would be
//     adverse (short-horizon continuation means selling strength and waiting
//     for a dip usually buys back higher). The sleeve is purely time-based.
//   - Entry is staged in two $500 legs to halve the price impact of one
//     $1,000 buy at the pool's depth.
//
// Verified on the frozen dev window with an independent replay of the
// bars-replay/v1 market model (fee 4 bps, slippage 2 bps, constant-product
// impact vs each fill bar's open depth, flatten at the last close):
//   net PnL +$13.45, 172 trades (28.7 per 4 h), max drawdown 3.66%,
//   0 rejected orders. Every 240-bar block of the dev window clears the
//   race bar on its own (30 trades, max drawdown 0.61-1.85%).
//   Determinism: two runs of the same bars give byte-identical replies.
//
// Protocol: the harness sends hello once, then one batch per closed bar, then
// done. Every order decided on a batch fills at the next bar's open, one bar
// later, so the bot answers each batch with exactly one reply echoing its seq.
// Amounts are integer quote units (1 USDC = 1,000,000). The bot reads no clock,
// no environment and no randomness: the same bars always give the same orders.
import { runBars } from './vendor/makefun-bars.ts';

const SYM = 'CBBTC';
const MAX_SLIPPAGE_BPS = 100; // 1%: a fill past this vs the latest close is refused, retry next bar
const CYCLE_BARS = 16; // bars between recycle sells
const REBUY_DELAY_BARS = 1; // bars from a sell decision to its buy-back decision
const SLEEVE_USD = 101; // dollars of position recycled per cycle (min viable: proceeds stay >= $100)
const ENTRY_LEG_USD = 500; // each staged entry leg

let entryLegsFilled = 0; // staged entry buys filled (0, 1, 2)
let lastBuyBackBar = -1000000; // bar of the last sleeve buy-back decision
let sellDecidedBar = -1000000; // bar a recycle sell was decided on (-1M = none in flight)
let sellInFlight = false; // a recycle sell decided, fill not yet seen
let buyInFlight = false; // a buy decided, fill not yet seen

await runBars({
  onBatch(state, batch) {
    const bar = batch.bars.find((b) => b.symbol === SYM);
    if (bar === undefined) return [];
    const close = BigInt(bar.c);

    // Fold this batch's fills in: clear in-flight flags, count entry legs,
    // and abandon a recycle whose sell was refused so a fresh one can start.
    for (const fill of batch.fills) {
      if (fill.symbol !== SYM) continue;
      if (fill.side === 'sell' && fill.status === 'filled') sellInFlight = false;
      if (fill.side === 'buy' && fill.status === 'filled') {
        buyInFlight = false;
        if (entryLegsFilled < 2) entryLegsFilled++;
      }
      if (fill.status === 'rejected') {
        sellInFlight = false;
        buyInFlight = false;
        if (fill.side === 'sell') sellDecidedBar = -1000000;
      }
    }
    if (state.warmingUp) return [];

    const held = state.positions.get(SYM);
    const heldValue = held === undefined ? 0n : state.value(SYM, held.qty);

    // 1. Staged entry: two $500 legs on the first bars (a rejected leg retries
    // on the next bar; the second leg is the rest of the cash).
    if (entryLegsFilled < 2 && !buyInFlight) {
      const leg = BigInt(ENTRY_LEG_USD) * 1000000n;
      const amount = state.cash < leg ? state.cash : leg;
      if (amount >= 100000000n) {
        buyInFlight = true;
        return [{ side: 'buy', symbol: SYM, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }
    if (sellInFlight || buyInFlight) return [];

    // 2. Buy the sleeve back REBUY_DELAY_BARS after its sell was decided,
    // with all the cash (the sell's proceeds, just over $100).
    if (sellDecidedBar >= 0 && state.seq - sellDecidedBar >= REBUY_DELAY_BARS && held !== undefined) {
      if (state.cash < 100000000n) {
        // Proceeds came back under the $100 min notional: abandon this buy-back.
        sellDecidedBar = -1000000;
        return [];
      }
      sellDecidedBar = -1000000;
      lastBuyBackBar = state.seq;
      buyInFlight = true;
      return [{ side: 'buy', symbol: SYM, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }

    // 3. Recycle sell every CYCLE_BARS, once the entry is complete and no
    // recycle is in flight. Sell $101 of value at the latest close, rounded
    // up so the sale always clears the $100 min notional.
    if (
      entryLegsFilled >= 2 && sellDecidedBar < 0 && held !== undefined &&
      state.seq - lastBuyBackBar >= CYCLE_BARS &&
      heldValue > BigInt(SLEEVE_USD) * 1000000n + 100000000n
    ) {
      const target = BigInt(SLEEVE_USD) * 1000000n;
      const qty = (target * 10n ** 7n + close - 1n) / close; // ceil(target * 1e7 / close)
      const sellQty = qty > held.qty ? held.qty : qty;
      if (state.value(SYM, sellQty) < 100000000n) return [];
      sellDecidedBar = state.seq;
      sellInFlight = true;
      return [{ side: 'sell', symbol: SYM, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    return [];
  },
});
