# FlowSurge — strategy notes

Paper-trading bot for make.fun's `pumpfun-replay/v2` harness
(`u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c`).

## Idea

Most pump.fun coins die in minutes; a few spike hard on a wave of fresh
buyers. FlowSurge buys the *flow*: a young curve whose recent tape
(trade-count window, not slots) shows strong net SOL inflow from many
distinct buyers, with the price rising but not yet vertical and the newer
half of the tape still net-positive. It exits fast: a high take-profit lets
runners run, a tight stop-loss and a short maximum hold cut losers, and a
fade exit sells when the tape's net flow turns clearly negative. A
take-profit ladder was tested and rejected: banking half early cut the
runners' gains roughly in half on the dev window, so `ladderAt` is 0.

## Entry (all must hold)

- Curve age between `minAgeSlots` and `maxAgeSlots` after its CreateEvent.
- Tape (last `tapeTrades` trades): net inflow ≥ `minNetSol`, buys ≥
  `minBuys` from ≥ `minBuyers` distinct wallets, largest buyer ≤
  `maxBuyerShare` of buy SOL.
- Price up between `minRise` and `maxRise` over the tape, within
  `nearHigh` of the tape high, and newer-half net inflow ≥ `accel` × older
  half (accel 0 = newer half just not net-negative).
- Real SOL reserves between `minRealSol` and `maxRealSol`.
- One entry per curve (`maxEntriesPerMint`), `cooldownSlots` after an exit.

## Exits (first trigger wins)

- Stop-loss at `stopLoss` vs cost; take-profit at `takeProfit`.
- Trailing stop `trailDrop` below peak once up `trailArm`.
- `maxHoldSlots`; fade exit when net flow over `fadeTrades` trades falls
  below `fadeNetSol`; big-sell exit on a single sell ≥ `bigSellSol`
  (off when 0); ladder half-sell at `ladderAt` (off when 0).

## Tuning

Parameters were swept on the kit's dev window with a local engine port
(`tools/sweep.ts`, in scratch, not shipped), ranking by mean net PnL over
four failed-tx keys and preferring flat regions over the single best cell,
then checked for robustness by scoring the WORSE of the two time-halves
of the dev window (`tools/halfsweep.ts`) instead of the full window alone.

## Dev-window numbers (kit `grade-local --driver process`)

net PnL **+1.109 SOL** (return 11.1%), 320 fills over 160 coins, 160 round
trips, 26.3% wins, max drawdown 5.0%, guardrails met. Without the 3 best
coins: +0.11 SOL (still positive); at 2x fees: +0.388 SOL. Both time-halves
positive (+0.19 / +0.98 SOL). L1 regrade reproduced byte for byte. Only
flags: `chain_warnings`, `fee_fallback` (grade metadata, not a submit block).

Chosen settings (flat region, not a spike): stake 0.30 SOL (0.25–0.50 all
score 1.15–1.20; the 1% reserve cap binds above 0.30), minRise 0.02,
maxAge 900 slots, take-profit 1.5, stop-loss −8%, trail 0.20 below peak,
max hold 450 slots. The ladder was tested and rejected (banking half at
+60% cut dev PnL from +0.735 to +0.373 at 0.12 SOL stake).

## Caveat

The kit's block-surrogate stress test reshuffles trade blocks, which breaks
the tape timing every momentum entry depends on, so a negative stress median
is a warning about coin-dependence, not a forecast of the fresh sequential
6h final window. The half-window split is the better analog.
