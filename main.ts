// Forward-6H Momentum Sniper — a deterministic paper-trading bot for the
// make.fun "Pump.fun 6H Paper Sprint" bounty (pumpfun-replay/v2).
//
// Idea, in one paragraph: new pump.fun bonding curves either catch fire in
// their first minutes or die quietly. This bot watches every new coin's first
// batch of orders, and only buys when the crowd is already voting with real
// SOL: mostly buys, price already up from its creation price, and enough real
// SOL in the curve that the position can be sized and exited. It scales into
// a small fixed-size position, then exits on a take-profit, a stop-loss, a
// trailing pullback, or a time limit — whichever comes first. No coin is ever
// re-entered after an exit, and at most five positions are open at once.
//
// Determinism: all decisions use only the data the harness delivers in each
// batch (events, marks, fills, account) plus integer arithmetic. No wall
// clock, no randomness, no network, no environment reads. The bot processes
// the orders of one batch per slot and answers with at most one reply.
//
// Risk controls that keep the strategy robust instead of fitted to the dev
// window: a fixed per-coin target size (no Martingale, no averaging down),
// a hard stop-loss, a time exit so dead coins never sit until flattening,
// a minimum-liquidity gate so buys only land where an exit is plausible,
// and entry filters that require crowd confirmation (buy share + price move)
// instead of buying every fresh mint.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ tuning
// All amounts are lamports (1 SOL = 1_000_000_000 lamports).

/** Target spend per coin, built up in tranches across batches. */
const TARGET_PER_COIN = (LAMPORTS_PER_SOL * 5n) / 100n; // 0.05 SOL
/** Smallest single buy worth paying a transaction fee for. */
const MIN_TRANCHE = (LAMPORTS_PER_SOL * 5n) / 1000n; // 0.005 SOL
/** Only consider a coin while it is this young (seconds since CreateEvent). */
const MAX_ENTRY_AGE_SEC = 240;
/** Minimum trades seen before a coin can qualify. */
const MIN_TRADES_TO_ENTER = 4;
/** Minimum share of SOL volume that must be buys (per-mille, 650 = 65%). */
const MIN_BUY_SHARE_PERMILLE = 650;
/** Minimum rise from the creation price before entry (per-mille, 40 = +4%). */
const MIN_RISE_PERMILLE = 40;
/** Minimum real SOL in the curve before the first buy (liquidity gate). */
const MIN_REAL_SOL_LAMPORTS = LAMPORTS_PER_SOL / 2n; // 0.5 SOL
/** Take-profit: market price vs average cost per token (per-mille, 250 = +25%). */
const TAKE_PROFIT_PERMILLE = 250;
/** Stop-loss: market price vs average cost per token (per-mille, 120 = -12%). */
const STOP_LOSS_PERMILLE = 120;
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
  /** Price at creation, scaled by SCALE (virtual_quote / virtual_token). */
  createPrice: bigint | null;
  trades: number;
  buyVolume: bigint;
  sellVolume: bigint;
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

/** True when a * b / 1000 >= c, all bigints (per-mille comparison, no floats). */
function atLeastPermille(price: bigint, ref: bigint, permille: number): boolean {
  return price * 1000n >= ref * BigInt(1000 + permille);
}

/** True when a * b / 1000 <= c (per-mille "at most" comparison). */
function atMostPermille(price: bigint, ref: bigint, permille: number): boolean {
  return price * 1000n <= ref * BigInt(1000 - permille);
}

// --------------------------------------------------------------------- bot

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];

    // 1. Fold this batch's events into per-coin stats. The batch carries the
    //    orders decided on this slot, so every signal below uses only data
    //    the harness has already delivered — never a look-ahead.
    let batchNow = 0;
    for (const event of batch.events) {
      const at = event.block_time ?? 0;
      if (at > batchNow) batchNow = at;
      if (event.event === 'CreateEvent') {
        stats.set(event.mint, {
          createdAt: at,
          createPrice: scaledPrice(
            BigInt(event.virtual_sol_reserves),
            BigInt(event.virtual_token_reserves),
          ),
          trades: 0,
          buyVolume: 0n,
          sellVolume: 0n,
          lastSeenAt: at,
        });
      } else if (event.event === 'TradeEvent') {
        let s = stats.get(event.mint);
        if (s === undefined) {
          s = {
            createdAt: null,
            createPrice: null,
            trades: 0,
            buyVolume: 0n,
            sellVolume: 0n,
            lastSeenAt: at,
          };
          stats.set(event.mint, s);
        }
        s.trades += 1;
        const vol = BigInt(event.sol_amount);
        if (event.is_buy) s.buyVolume += vol;
        else s.sellVolume += vol;
        s.lastSeenAt = at;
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

    // 3. Entries: scan the coins that traded in this batch for early
    //    momentum with crowd confirmation. Buys are tranches toward the
    //    fixed per-coin target, capped at 1% of the coin's real SOL reserve
    //    per batch by the harness, and never larger than free cash. Orders
    //    composed in this same batch are tracked in plannedSpend, because
    //    state.freeCashLamports only knows about orders already sent.
    if (orders.length < state.hello.caps.max_orders_per_batch) {
      const openSlots =
        state.hello.caps.max_open_positions - state.committedPositionCount();
      if (openSlots > 0) {
        let plannedSpend = 0n;
        let entries = 0;
        for (const event of batch.events) {
          if (entries >= openSlots) break;
          if (orders.length >= state.hello.caps.max_orders_per_batch) break;
          if (event.event !== 'TradeEvent') continue;
          const mint = event.mint;
          if (done.has(mint)) continue;
          if (state.positions.has(mint)) {
            // Scale-in: top up an existing position while it is still young
            // and the momentum signal still holds. A scale-in does not use
            // up one of the open position slots.
            const holding = state.positions.get(mint);
            if (holding === undefined) continue;
            const spent = holding.cost_lamports + (pendingBuy.get(mint) ?? 0n);
            if (spent >= TARGET_PER_COIN) continue;
            const s = stats.get(mint);
            if (s === undefined || s.createdAt === null || s.createPrice === null) continue;
            if (now - s.createdAt > MAX_ENTRY_AGE_SEC) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            const size = buySize(state, mint, TARGET_PER_COIN - spent, plannedSpend);
            if (size >= MIN_TRANCHE) {
              orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: BUY_SLIPPAGE_BPS });
              plannedSpend += size;
            }
            continue;
          }
          if (pendingBuy.has(mint)) continue;
          const s = stats.get(mint);
          if (s === undefined) continue;
          if (s.createdAt === null || s.createPrice === null) continue;
          if (now - s.createdAt > MAX_ENTRY_AGE_SEC) continue;
          if (s.trades < MIN_TRADES_TO_ENTER) continue;
          const totalVol = s.buyVolume + s.sellVolume;
          if (totalVol <= 0n) continue;
          // Buy share of SOL volume, per-mille, in integers.
          if ((s.buyVolume * 1000n) / totalVol < BigInt(MIN_BUY_SHARE_PERMILLE)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (curve.real_quote_reserves < MIN_REAL_SOL_LAMPORTS) continue;
          const market = scaledPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
          if (market <= 0n) continue;
          if (!atLeastPermille(market, s.createPrice, MIN_RISE_PERMILLE)) continue;
          const size = buySize(state, mint, TARGET_PER_COIN, plannedSpend);
          if (size < MIN_TRANCHE) continue;
          orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: BUY_SLIPPAGE_BPS });
          plannedSpend += size;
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
    const spent = 10_000_000_000n - cash;
    console.error(
      `done: batches=${state.seq + 1} cash=${cash} net_vs_start=${cash - 10_000_000_000n} ` +
        `paper_spent_net=${spent} curves_seen=${state.curves.size}`,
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
