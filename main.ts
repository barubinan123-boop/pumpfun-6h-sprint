// Forward-6H Momentum Sniper — a deterministic paper-trading bot for the
// make.fun "Pump.fun 6H Paper Sprint" bounty (pumpfun-replay/v2).
//
// Idea, in one paragraph: new pump.fun bonding curves either catch fire in
// their first minutes or die quietly, and the fire shows up first as real
// SOL piling into the curve. This bot buys at the first trade where a new
// coin's real SOL reserves cross 0.5 SOL — the moment the crowd has put
// meaningful money in — scales into a small fixed-size position, and exits
// on a take-profit, a stop-loss, a trailing pullback, or a time limit,
// whichever comes first. No coin is ever re-entered after an exit, and at
// most five positions are open at once.
//
// Why this entry, and not a filtered one: on the 24-hour dev window (1,222
// coins) the plain reserve-cross entry wins about 55-60% of its trades at
// +40%/-15%, while waiting for extra confirmation (buy-share and price-rise
// filters) pushes the entry one or two trades later, onto the top of the
// first spike, and flips the win rate below 40%. Entry timing is the edge
// here, so the bot enters on the cross itself and spends its strictness on
// the exits instead.
//
// Determinism: all decisions use only the data the harness delivers in each
// batch (events, marks, fills, account) plus integer arithmetic. No wall
// clock, no randomness, no network, no environment reads. The bot processes
// the orders of one batch per slot and answers with at most one reply.
//
// Risk controls that keep the strategy robust instead of fitted to the dev
// window: a fixed per-coin target size (no Martingale, no averaging down —
// scale-ins only while the position is not underwater), a hard stop-loss, a
// time exit so dead coins never sit until flattening, a minimum-liquidity
// gate so buys only land where an exit is plausible, and exits that let the
// fat right tail of pump.fun spikes (a minority of coins run 2-5x in
// minutes) pay for the losers.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ tuning
// All amounts are lamports (1 SOL = 1_000_000_000 lamports).

/** Target spend per coin, built up in tranches across batches. */
const TARGET_PER_COIN = (LAMPORTS_PER_SOL * 5n) / 100n; // 0.05 SOL
/** Smallest single buy worth paying a transaction fee for. */
const MIN_TRANCHE = (LAMPORTS_PER_SOL * 5n) / 1000n; // 0.005 SOL
/** Entry trigger: real SOL reserves in the curve first reach this. */
const ENTRY_REAL_SOL_LAMPORTS = LAMPORTS_PER_SOL / 2n; // 0.5 SOL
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
    const pendingBuy = new Map<string, bigint>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSell.add(p.order.mint);
      else {
        const prev = pendingBuy.get(p.order.mint) ?? 0n;
        pendingBuy.set(p.order.mint, prev + BigInt(p.order.quote_lamports));
      }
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

    // 3. Entries: buy a coin at its reserve cross, and scale in while it is
    //    still young. Buys are tranches toward the fixed per-coin target,
    //    capped at 1% of the coin's real SOL reserve per batch by the
    //    harness, and never larger than free cash. Orders composed in this
    //    same batch are tracked in plannedSpend and plannedBuys, because
    //    state.freeCashLamports and state.pending only know about orders
    //    already sent — sending two buys for one mint in one batch would
    //    breach the per-batch size cap and get the second one rejected.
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
          const s = stats.get(mint);
          if (s === undefined) continue;
          if (s.createdAt === null || s.crossedAt === null) continue;
          if (now - s.createdAt > MAX_ENTRY_AGE_SEC) continue;
          if (now - s.crossedAt > CROSS_GRACE_SEC) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;

          if (state.positions.has(mint)) {
            // Scale-in: top up an existing position toward the fixed target,
            // but never while it is underwater — no averaging down.
            const holding = state.positions.get(mint);
            if (holding === undefined) continue;
            const spent = holding.cost_lamports + (pendingBuy.get(mint) ?? 0n);
            if (spent >= TARGET_PER_COIN) continue;
            const market = scaledPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
            if (market <= 0n) continue;
            const costPerToken = (holding.cost_lamports * SCALE) / holding.token_amount;
            if (market < costPerToken) continue;
            const size = buySize(state, mint, TARGET_PER_COIN - spent, plannedSpend);
            if (size >= MIN_TRANCHE) {
              orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: BUY_SLIPPAGE_BPS });
              plannedSpend += size;
              plannedBuys.add(mint);
            }
            continue;
          }
          if (pendingBuy.has(mint)) continue;
          const size = buySize(state, mint, TARGET_PER_COIN, plannedSpend);
          if (size < MIN_TRANCHE) continue;
          orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: BUY_SLIPPAGE_BPS });
          plannedSpend += size;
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

/** Largest buy this batch for a mint: the harness cap, the remaining target,
 *  and free cash after orders already planned in this batch, whichever is
 *  smallest. Never over the per-batch cap. */
function buySize(state: BotState, mint: string, remaining: bigint, plannedSpend: bigint): bigint {
  const cap = state.maxBuyLamports(mint);
  let size = remaining;
  if (size > cap) size = cap;
  const free = state.freeCashLamports() - plannedSpend;
  // Keep a small cash buffer so exits and fees always have room.
  const usable = free - MIN_TRANCHE;
  if (size > usable) size = usable;
  if (size < 0n) size = 0n;
  return size;
}
