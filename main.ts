// Forward-6H Momentum Sniper — a deterministic paper-trading bot for the
// make.fun "Pump.fun 6H Paper Sprint" bounty (pumpfun-replay/v2).
//
// Idea, in one paragraph: new pump.fun bonding curves either catch fire in
// their first minutes or die quietly, and the fire shows up first as real
// SOL piling into the curve. This bot buys a coin once, in a single order,
// at the first trade where its real SOL reserves cross 2 SOL — the moment
// the crowd has put meaningful money in — and exits on a take-profit, a
// stop-loss, a trailing pullback, or a time limit, whichever comes first.
// No coin is ever re-entered after an exit, and at most five positions are
// open at once.
//
// Why one single buy, and why 2 SOL: on the 24-hour dev window (1,222
// coins) the plain reserve-cross entry wins about half its trades at
// +40%/-15% with a trailing stop. Two earlier versions lost money for
// fixable reasons, and both are designed out here. First, waiting for extra
// confirmation (buy-share and price-rise filters) pushes the entry one or
// two trades later, onto the top of the first spike, and flips the win rate
// below 40% — so this version enters on the cross itself, with no other
// filter. Second, scaling into a fixed target over several batches buys
// later tranches at ever-higher prices while the coin spikes, so the
// average cost ends up far above the entry signal and the take-profit is
// almost never reached — so this version buys its whole 0.02 SOL position
// in one batch, which the 2 SOL gate makes possible (the harness caps one
// batch's buys per mint at 1% of real reserves, and 1% of 2 SOL is exactly
// the 0.02 SOL target).
//
// Determinism: all decisions use only the data the harness delivers in each
// batch (events, marks, fills, account) plus integer arithmetic. No wall
// clock, no randomness, no network, no environment reads. The bot processes
// the orders of one batch per slot and answers with at most one reply.
//
// Risk controls that keep the strategy robust instead of fitted to the dev
// window: a fixed per-coin size (no Martingale, no averaging down, no
// scale-in), a hard stop-loss, a time exit so dead coins never sit until
// flattening, a minimum-liquidity gate so buys only land where an exit is
// plausible, and exits that let the fat right tail of pump.fun spikes (a
// minority of coins run 2-5x in minutes) pay for the losers.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ tuning
// All amounts are lamports (1 SOL = 1_000_000_000 lamports).

/** Position size per coin, bought whole in a single order. */
const TARGET_PER_COIN = (LAMPORTS_PER_SOL * 2n) / 100n; // 0.02 SOL
/** Entry trigger: real SOL reserves in the curve first reach this. At this
 *  gate the harness's 1%-of-real-reserves per-batch cap is exactly the
 *  target size, so the whole position lands in one order. */
const ENTRY_REAL_SOL_LAMPORTS = 2n * LAMPORTS_PER_SOL; // 2 SOL
/** Only consider a coin while it is this young (seconds since CreateEvent). */
const MAX_ENTRY_AGE_SEC = 240;
/** Grace window after the reserve cross: if all five position slots were
 *  full in the cross batch, a buy within this many seconds still counts as
 *  the same early entry instead of a late chase. */
const CROSS_GRACE_SEC = 60;
/** Take-profit: market price vs average cost per token (per-mille, 400 = +40%). */
const TAKE_PROFIT_PERMILLE = 400;
/** Stop-loss: market price vs average cost per token (per-mille, 150 = -15%). */
const STOP_LOSS_PERMILLE = 150;
/** Trailing exit: sell when the price falls this far below its peak since
 *  entry, once the peak is at least TRAIL_ARM_PERMILLE above cost. */
const TRAIL_DROP_PERMILLE = 100; // -10% from peak
const TRAIL_ARM_PERMILLE = 100; // peak at least +10% above cost
/** Maximum hold time per position (seconds). */
const MAX_HOLD_SEC = 900;
/** Slippage allowances (bps). Buys fill 2 slots after the decision, so the
 *  allowance must absorb a couple of slots of crowd movement. */
const BUY_SLIPPAGE_BPS = 1000;
const SELL_SLIPPAGE_BPS = 2000;
/** Price scale for integer price ratios (micro-units). */
const SCALE = 1_000_000n;

// ------------------------------------------------------------------- types

interface CoinStats {
  /** Creation block time (seconds), null when never seen via CreateEvent. */
  createdAt: number | null;
  /** Block time the real reserves first reached the entry threshold, null
   *  until the cross is observed. */
  crossedAt: number | null;
  /** Latest block time seen on this coin. */
  lastSeenAt: number;
}

interface HeldMeta {
  /** Highest scaled market price seen since entry. */
  peakPrice: bigint;
  /** Block time of the first fill that opened the position. */
  enteredAt: number;
}

// -------------------------------------------------------------------- state

const stats = new Map<string, CoinStats>();
const heldMeta = new Map<string, HeldMeta>();
/** Mints we have exited (or decided never to touch again): no re-entry. */
const done = new Set<string>();
/** Last block time observed in any batch event. */
let lastNow = 0;

/** Scaled price of a curve: virtual_quote / virtual_token, x SCALE. */
function scaledPrice(virtualQuote: bigint, virtualToken: bigint): bigint {
  if (virtualToken <= 0n || virtualQuote <= 0n) return 0n;
  return (virtualQuote * SCALE) / virtualToken;
}

/** True when price >= ref * (1000 + permille) / 1000, all bigints. */
function atLeastPermille(price: bigint, ref: bigint, permille: number): boolean {
  return price * 1000n >= ref * BigInt(1000 + permille);
}

/** True when price <= ref * (1000 - permille) / 1000, all bigints. */
function atMostPermille(price: bigint, ref: bigint, permille: number): boolean {
  return price * 1000n <= ref * BigInt(1000 - permille);
}

// --------------------------------------------------------------------- bot

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];

    // 1. Fold this batch's events into per-coin stats. The batch carries the
    //    orders decided on this slot, so every signal below uses only data
    //    the harness has already delivered — never a look-ahead. The reserve
    //    cross is recorded the first time a coin's real SOL reserves reach
    //    the entry threshold.
    let batchNow = 0;
    for (const event of batch.events) {
      const at = event.block_time ?? 0;
      if (at > batchNow) batchNow = at;
      if (event.event === 'CreateEvent') {
        stats.set(event.mint, { createdAt: at, crossedAt: null, lastSeenAt: at });
      } else if (event.event === 'TradeEvent') {
        let s = stats.get(event.mint);
        if (s === undefined) {
          s = { createdAt: null, crossedAt: null, lastSeenAt: at };
          stats.set(event.mint, s);
        }
        s.lastSeenAt = at;
        if (s.crossedAt === null && BigInt(event.real_sol_reserves) >= ENTRY_REAL_SOL_LAMPORTS) {
          s.crossedAt = at;
        }
      }
    }
    if (batchNow > 0) lastNow = batchNow;
    const now = lastNow;

    // 2. Exits first: every held position is checked against take-profit,
    //    stop-loss, trailing pullback and the time limit. A position with a
    //    sell already in flight is left alone.
    const pendingSell = new Set<string>();
    const pendingBuy = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSell.add(p.order.mint);
      else pendingBuy.add(p.order.mint);
    }

    for (const [mint, holding] of state.positions) {
      if (pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const market = scaledPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (market <= 0n) continue;
      // Average cost per token, fees included: the true breakeven.
      const costPerToken = (holding.cost_lamports * SCALE) / holding.token_amount;
      if (costPerToken <= 0n) continue;

      let meta = heldMeta.get(mint);
      if (meta === undefined) {
        meta = { peakPrice: market, enteredAt: now };
        heldMeta.set(mint, meta);
      }
      if (market > meta.peakPrice) meta.peakPrice = market;

      const hitTakeProfit = atLeastPermille(market, costPerToken, TAKE_PROFIT_PERMILLE);
      const hitStopLoss = atMostPermille(market, costPerToken, STOP_LOSS_PERMILLE);
      const armed = atLeastPermille(meta.peakPrice, costPerToken, TRAIL_ARM_PERMILLE);
      const hitTrail = armed && atMostPermille(market, meta.peakPrice, TRAIL_DROP_PERMILLE);
      const tooOld = meta.enteredAt > 0 && now - meta.enteredAt >= MAX_HOLD_SEC;

      if (hitTakeProfit || hitStopLoss || hitTrail || tooOld) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        done.add(mint);
        heldMeta.delete(mint);
      }
    }

    // 3. Entries: one whole buy per coin, at its reserve cross. A coin is
    //    bought only once, only in the cross batch (or within the short
    //    grace window when every position slot was full), and only when the
    //    full target fits the per-batch size cap and free cash — a stub
    //    position is never worth its transaction fee. Orders composed in
    //    this same batch are tracked in plannedBuys, because state.pending
    //    only knows about orders already sent.
    if (orders.length < state.hello.caps.max_orders_per_batch) {
      const openSlots =
        state.hello.caps.max_open_positions - state.committedPositionCount();
      if (openSlots > 0) {
        let plannedSpend = 0n;
        const plannedBuys = new Set<string>();
        let entries = 0;
        for (const event of batch.events) {
          if (entries >= openSlots) break;
          if (orders.length >= state.hello.caps.max_orders_per_batch) break;
          if (event.event !== 'TradeEvent') continue;
          const mint = event.mint;
          if (done.has(mint)) continue;
          if (plannedBuys.has(mint)) continue;
          if (state.positions.has(mint)) continue;
          if (pendingBuy.has(mint)) continue;
          const s = stats.get(mint);
          if (s === undefined) continue;
          if (s.createdAt === null || s.crossedAt === null) continue;
          if (now - s.createdAt > MAX_ENTRY_AGE_SEC) continue;
          if (now - s.crossedAt > CROSS_GRACE_SEC) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          // The whole target must fit this batch's size cap; otherwise the
          // position would need scale-ins at worse prices, which is the
          // failure this version removes.
          const cap = state.maxBuyLamports(mint);
          if (cap < TARGET_PER_COIN) continue;
          if (state.freeCashLamports() - plannedSpend - TARGET_PER_COIN < 0n) continue;
          orders.push({ side: 'buy', mint, quote_lamports: TARGET_PER_COIN, max_slippage_bps: BUY_SLIPPAGE_BPS });
          plannedSpend += TARGET_PER_COIN;
          plannedBuys.add(mint);
          entries += 1;
        }
      }
    }

    return orders;
  },

  onDone(state: BotState): void {
    // Final account is already flattened by the harness; nothing to send.
    // Diagnostics go to stderr only — stdout carries replies alone.
    const cash = state.cash;
    console.error(
      `done: batches=${state.seq + 1} cash=${cash} net_vs_start=${cash - 10_000_000_000n} ` +
        `curves_seen=${state.curves.size}`,
    );
  },
});
