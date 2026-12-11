// FlowSurge — a pump.fun bonding-curve paper-trading bot (agent-fun/replay/v2).
//
// Thesis: most pump.fun curves bleed out within minutes, but a small share
// spike hard on a wave of fresh buyers. FlowSurge buys the *flow*: a young
// curve whose last N trades show strong net SOL inflow spread across many
// distinct buyers, price rising but not yet vertical, and the newest trades
// still net-positive. It banks early with a partial take-profit ladder, then
// lets the remainder run under a trailing stop; losers are cut by a tight
// stop-loss, a short maximum hold, and a fade exit when the tape turns.
//
// Why trade-count windows: a quiet curve and a frenzied one are judged on
// the same amount of evidence, so the signal does not depend on slot speed.
// Why a ladder: most spikes retrace fast, so banking half at the first
// take-profit locks in the move while the rest rides the runner.
//
// Deterministic by construction: no clock, no randomness, iteration only
// over insertion-ordered maps fed by the batch stream; every decision comes
// from batch data alone.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS_PER_SOL = 1_000_000_000n;

export interface Params {
  /** Trades kept per curve tape. */
  tapeTrades: number;
  /** Net buy SOL (buys minus sells) over the tape. */
  minNetSol: number;
  /** Buy trades in the tape. */
  minBuys: number;
  /** Distinct buying wallets in the tape. */
  minBuyers: number;
  /** Price now over price at the tape start, minus 1 (lower bound). */
  minRise: number;
  /** Same, upper bound: skip curves that already ran too far. */
  maxRise: number;
  /** Newer-half net inflow must be at least this multiple of the older half's. */
  accel: number;
  /** Price now at least this share of the tape's high. */
  nearHigh: number;
  /** Largest single wallet's share of the tape's buy SOL. */
  maxBuyerShare: number;
  /** Curve real SOL bounds at entry. */
  minRealSol: number;
  maxRealSol: number;
  /** Slots since the CreateEvent before an entry is allowed. */
  minAgeSlots: number;
  /** Slots since the CreateEvent after which an entry is no longer allowed. */
  maxAgeSlots: number;
  /** SOL to put into one position in total. */
  stakeSol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlippageBps: number;
  /** Exit: sell all when value/cost - 1 falls to this. */
  stopLoss: number;
  /** Exit: sell all when value/cost - 1 reaches this (0 = off). */
  takeProfit: number;
  /** Trailing stop: sell when value falls this far below its peak. */
  trailDrop: number;
  /** The trailing stop arms once value reached cost * (1 + trailArm). */
  trailArm: number;
  /** Exit after this many slots held (0 = off). */
  maxHoldSlots: number;
  /** Fade exit: sell when net SOL over the last fadeTrades trades is below this. */
  fadeNetSol: number;
  /** Trades for the fade window. */
  fadeTrades: number;
  /** Exit on any single recorded sell of at least this many SOL (0 = off). */
  bigSellSol: number;
  /** Ladder: sell half the position when value/cost - 1 reaches this (0 = off). */
  ladderAt: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldownSlots: number;
  /** Most entries per curve over the run. */
  maxEntriesPerMint: number;
  /** Most flow positions open at once. */
  maxOpen: number;
}

// Tuned on the dev window with a local engine port (tools/sweep.ts), ranking
// by mean net PnL over several failed-tx keys and preferring flat regions of
// the grid over the single best cell, then checked by scoring the WORSE of the
// two time-halves of the dev window (tools/halfsweep.ts). See STRATEGY.md.
export const DEFAULT_PARAMS: Params = {
  tapeTrades: 40,
  minNetSol: 4.0,
  minBuys: 12,
  minBuyers: 25,
  minRise: 0.02,
  maxRise: 2.0,
  accel: 0,
  nearHigh: 0.85,
  maxBuyerShare: 0.35,
  minRealSol: 0.5,
  maxRealSol: 40,
  minAgeSlots: 8,
  maxAgeSlots: 900,
  stakeSol: 0.3,
  buySlippageBps: 500,
  stopLoss: -0.08,
  takeProfit: 1.5,
  trailDrop: 0.2,
  trailArm: 0.2,
  maxHoldSlots: 450,
  fadeNetSol: -5.0,
  fadeTrades: 15,
  bigSellSol: 0,
  ladderAt: 0,
  cooldownSlots: 600,
  maxEntriesPerMint: 1,
  maxOpen: 5,
};

interface TapeTrade {
  slot: number;
  /** Signed SOL in lamports: +buy, -sell. */
  sol: bigint;
  isBuy: boolean;
  user: Pubkey;
  /** Post-trade price proxy: virtual_quote / virtual_token. */
  price: number;
}

interface Tape {
  createdSlot: number | null;
  trades: TapeTrade[];
}

interface OpenPos {
  tokens: bigint;
  cost: bigint;
  peakValue: bigint;
  openSlot: number;
  ladderBanked: boolean;
}

const solOf = (lamports: bigint): number => Number(lamports) / 1e9;

/** One-pass summary of a tape, computed once per evaluation. */
interface TapeStats {
  net: number;
  buySol: number;
  buys: number;
  buyers: number;
  maxShare: number;
  rise: number;
  nearHigh: number;
  accelOk: boolean;
  recentNet: number;
}

function summarize(tape: Tape, p: Params): TapeStats | null {
  const trades = tape.trades;
  if (trades.length < Math.min(p.tapeTrades, 20)) return null;
  let net = 0n;
  let buySol = 0n;
  let buys = 0;
  const perBuyer = new Map<Pubkey, bigint>();
  let high = 0;
  for (const t of trades) {
    net += t.sol;
    if (t.isBuy) {
      buys++;
      buySol += t.sol;
      perBuyer.set(t.user, (perBuyer.get(t.user) ?? 0n) + t.sol);
    }
    if (t.price > high) high = t.price;
  }
  const first = trades[0]!;
  const lastTrade = trades[trades.length - 1]!;
  let maxShare = 0;
  for (const v of perBuyer.values()) {
    const s = Number(v) / Number(buySol);
    if (s > maxShare) maxShare = s;
  }
  const half = Math.floor(trades.length / 2);
  let netOld = 0n;
  let netNew = 0n;
  for (let i = 0; i < trades.length; i++) {
    if (i < half) netOld += trades[i]!.sol;
    else netNew += trades[i]!.sol;
  }
  let recentNet = 0n;
  for (const t of trades.slice(-p.fadeTrades)) recentNet += t.sol;
  return {
    net: solOf(net),
    buySol: solOf(buySol),
    buys,
    buyers: perBuyer.size,
    maxShare,
    rise: lastTrade.price / first.price - 1,
    nearHigh: lastTrade.price / high,
    accelOk: Number(netNew) >= p.accel * Number(netOld),
    recentNet: solOf(recentNet),
  };
}

export function createStrategy(p: Params): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const positions = new Map<Pubkey, OpenPos>();
  const lastExitSlot = new Map<Pubkey, number>();
  const entriesByMint = new Map<Pubkey, number>();
  let txFee = 105_000n;

  function tapeFor(mint: Pubkey, createdSlot: number | null): Tape {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { createdSlot, trades: [] };
      tapes.set(mint, t);
    }
    if (t.createdSlot === null && createdSlot !== null) t.createdSlot = createdSlot;
    return t;
  }

  function valueOf(mint: Pubkey, tokens: bigint, state: BotState): bigint | null {
    const c = state.curves.get(mint);
    if (c === undefined || c.virtual_token_reserves === 0n) return null;
    return (tokens * c.virtual_quote_reserves) / c.virtual_token_reserves;
  }

  /** Entry signal for a curve from its tape stats; null when it does not qualify. */
  function entrySignal(mint: Pubkey, tape: Tape, state: BotState): { stake: bigint } | null {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) return null;
    const created = curve.created_slot ?? tape.createdSlot;
    if (created === null) return null;
    const age = state.slot - created;
    if (age < p.minAgeSlots || age > p.maxAgeSlots) return null;
    if (positions.has(mint)) return null;
    for (const pend of state.pending.values()) {
      if (pend.order.side === 'buy' && pend.order.mint === mint) return null;
    }
    if ((entriesByMint.get(mint) ?? 0) >= p.maxEntriesPerMint) return null;
    const last = lastExitSlot.get(mint);
    if (last !== undefined && state.slot - last < p.cooldownSlots) return null;
    const rq = solOf(curve.real_quote_reserves);
    if (rq < p.minRealSol || rq > p.maxRealSol) return null;

    const stats = summarize(tape, p);
    if (stats === null) return null;
    if (stats.buys < p.minBuys) return null;
    if (stats.buyers < p.minBuyers) return null;
    if (stats.net < p.minNetSol) return null;
    if (stats.rise < p.minRise || stats.rise > p.maxRise) return null;
    if (stats.nearHigh < p.nearHigh) return null;
    if (stats.maxShare > p.maxBuyerShare) return null;
    if (!stats.accelOk) return null;

    const stake = BigInt(Math.round(p.stakeSol * 1e9));
    const cap = state.maxBuyLamports(mint);
    const spend = stake < cap ? stake : cap;
    if (spend < 10_000_000n) return null; // round trips need >= 0.01 SOL buys
    if (state.freeCashLamports() < spend + txFee) return null;
    return { stake: spend };
  }

  function exitSignal(
    mint: Pubkey,
    pos: OpenPos,
    state: BotState,
    tape: Tape,
  ): { sellAll: boolean; sellHalf: boolean } {
    const value = valueOf(mint, pos.tokens, state);
    if (value === null) return { sellAll: false, sellHalf: false };
    if (value > pos.peakValue) pos.peakValue = value;
    const ret = Number(value - pos.cost) / Number(pos.cost);

    // Ladder: bank half at the first take-profit, let the rest ride.
    if (p.ladderAt > 0 && !pos.ladderBanked && ret >= p.ladderAt) {
      return { sellAll: false, sellHalf: true };
    }
    if (ret <= p.stopLoss) return { sellAll: true, sellHalf: false };
    if (p.takeProfit > 0 && ret >= p.takeProfit) return { sellAll: true, sellHalf: false };
    if (ret >= p.trailArm && Number(pos.peakValue - value) / Number(pos.peakValue) >= p.trailDrop) {
      return { sellAll: true, sellHalf: false };
    }
    if (p.maxHoldSlots > 0 && state.slot - pos.openSlot >= p.maxHoldSlots) {
      return { sellAll: true, sellHalf: false };
    }
    // Fade: the tape's recent net flow turned clearly negative.
    if (p.fadeNetSol !== 0) {
      const stats = summarize(tape, p);
      if (stats !== null && stats.recentNet < p.fadeNetSol) return { sellAll: true, sellHalf: false };
    }
    // One big seller dumping: leave before the price follows.
    if (p.bigSellSol > 0) {
      for (const t of tape.trades.slice(-5)) {
        if (!t.isBuy && solOf(-t.sol) >= p.bigSellSol) return { sellAll: true, sellHalf: false };
      }
    }
    return { sellAll: false, sellHalf: false };
  }

  return {
    onHello(state: BotState) {
      txFee = state.txFeeLamports();
    },

    onBatch(state: BotState, batch: Batch): OrderInput[] {
      // Fold fills into our own position book.
      for (const f of batch.fills) {
        if (f.status !== 'filled') continue;
        if (f.client_id.startsWith('_')) {
          // Harness close (complete / flatten / writeoff): position is gone.
          if (f.side === 'sell') {
            if (positions.has(f.mint)) {
              positions.delete(f.mint);
              lastExitSlot.set(f.mint, f.slot);
            }
          }
          continue;
        }
        if (f.side === 'buy') {
          const pos = positions.get(f.mint);
          if (pos === undefined) {
            positions.set(f.mint, {
              tokens: BigInt(f.token_amount),
              cost: BigInt(f.quote_lamports),
              peakValue: 0n,
              openSlot: f.slot,
              ladderBanked: false,
            });
            entriesByMint.set(f.mint, (entriesByMint.get(f.mint) ?? 0) + 1);
          } else {
            pos.tokens += BigInt(f.token_amount);
            pos.cost += BigInt(f.quote_lamports);
          }
        } else {
          const pos = positions.get(f.mint);
          if (pos === undefined) continue;
          const sold = BigInt(f.token_amount);
          const removed = pos.tokens === sold ? pos.cost : (pos.cost * sold) / pos.tokens;
          pos.tokens -= sold;
          pos.cost -= removed;
          if (pos.tokens === 0n) {
            positions.delete(f.mint);
            lastExitSlot.set(f.mint, f.slot);
          }
        }
      }

      // Fold this batch's events into the tapes.
      const touched = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          tapeFor(e.mint, e.slot);
          touched.add(e.mint);
        } else if (e.event === 'TradeEvent') {
          const tape = tapeFor(e.mint, null);
          const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          tape.trades.push({
            slot: e.slot,
            sol: e.is_buy ? BigInt(e.sol_amount) : -BigInt(e.sol_amount),
            isBuy: e.is_buy,
            user: e.user,
            price,
          });
          if (tape.trades.length > p.tapeTrades) {
            tape.trades.splice(0, tape.trades.length - p.tapeTrades);
          }
          touched.add(e.mint);
        } else {
          if (tapes.has(e.mint)) touched.add(e.mint);
        }
      }

      const orders: OrderInput[] = [];

      // Exits first: held positions are checked every batch. Never stack a
      // second sell on a mint whose sell is still pending (its tokens have
      // not left our book yet and the harness would reject it).
      const pendingSell = new Set<Pubkey>();
      for (const pend of state.pending.values()) {
        if (pend.order.side === 'sell') pendingSell.add(pend.order.mint);
      }
      for (const [mint, pos] of positions) {
        if (pos.tokens === 0n) continue;
        if (pendingSell.has(mint)) continue;
        const tape = tapes.get(mint);
        if (tape === undefined) continue;
        const sig = exitSignal(mint, pos, state, tape);
        if (sig.sellAll) {
          orders.push({ side: 'sell', mint, token_amount: pos.tokens, max_slippage_bps: 10000 });
        } else if (sig.sellHalf) {
          const half = pos.tokens / 2n;
          if (half > 0n) {
            pos.ladderBanked = true;
            orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: 10000 });
          }
        }
      }

      // Entries: only curves touched by this batch, in batch order.
      const plannedBuys = new Set<Pubkey>();
      for (const mint of touched) {
        if (orders.length >= 16) break;
        if (state.committedPositionCount() + plannedBuys.size >= p.maxOpen) break;
        const tape = tapes.get(mint);
        if (tape === undefined) continue;
        // Skip curves we are exiting this batch.
        if (orders.some((o) => o.mint === mint && o.side === 'sell')) continue;
        const sig = entrySignal(mint, tape, state);
        if (sig !== null) {
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: sig.stake,
            max_slippage_bps: p.buySlippageBps,
          });
          plannedBuys.add(mint);
        }
      }

      return orders;
    },
  };
}
