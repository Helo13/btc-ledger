# STRATEGY.md — BTC Ledger bot

## The problem in one paragraph

The score is **final BTC × (1 − worst drawdown)**. Holding BTC scores
exactly 1.0000, so a trade must earn more than it risks. Fifteen-minute
noise in the ETH/SOL/RAY-per-BTC ratios is about 0.4% a candle, and a round
trip costs 0.6% in fees, so trading every wiggle loses: the house momentum
baseline (buy 20% on an up candle, sell on a down candle) makes 440 trades
and scores **0.62** on the practice window. This bot therefore trades
rarely, and only when a move is big, slow and shared.

## The rule

Per asset (ETH, SOL, RAY), on every 15-minute close, all in exact integer
arithmetic (BigInt, prices in pBTC per unit):

- **Trend:** fast EMA (6 candles) above slow EMA (24 candles).
- **Momentum:** ROC over 12 candles ≥ **100 bps** (a ≥1% rise in 3 hours).
- **Confirmation:** at least one *other* asset also has ROC(12) ≥ 100 bps.
  A market-wide move (BTC selling off against everything) is real; one
  asset's 1% wiggle is noise.
- **Buy** 50% of total holdings when all three hold. At most two assets
  fit (50% + 50%), so a third signal in the same step waits.
- **Sell** 100% (the whole position) when the fast EMA falls back below the
  slow EMA. No trailing stop, no ROC exit: the EMA cross is the whole exit.
  After a sell, the asset cools down for 4 candles (1 hour) before it may
  be bought again, so a whipsaw cannot flip the bot straight back into the
  same dead trend. (Tested: the cooldown is neutral on the practice window
  — same 2 trades, same score — and only bites when the market actually
  whipsaws.)

## Why this shape

- **Confirmation kills chop.** Without it the same rule trades twice in the
  practice window's two flat days and gives back ~1%. With it, it makes
  **zero** trades there (score 1.0000 on days 1–2 alone).
- **Size 50% balances gain against drawdown.** 100% in one asset doubles
  the drawdown when the entry is early; 33% × 3 dilutes the best trend.
  50% × 2 was the best of the sizes tested (33/50/75/100).
- **The parameters sit on a flat plateau, not a sharp peak.** ROC 100–150
  bps, fast EMA 6–8, slow EMA 24–32 all give the identical practice
  score, so the rule is not tuned to one lucky threshold.

## Ledger

The bot keeps an exact shadow ledger of the replay engine: BTC balance,
quantities, pending orders and latest closes, all in integers. Its total
holdings and its affordability checks therefore match the engine exactly —
a buy it sends always fills, a sell always has the position behind it.
Orders fill at the next candle's open; a pending order is settled when the
asset's next line arrives (or dropped if a candle is missing).

## Practice-window result (grade-local, --driver process)

- **Score 1.0501** (1,050,128,185,727 pBTC), final **1.0725 BTC**,
  worst drawdown **2.09%**, **2 trades** (one 50% buy in ETH, one in RAY,
  both on the day-3 surge, held to the end).
- Days 1–2 alone: 0 trades, score 1.0000. Day 3 alone: score 1.0454.
- For comparison: hold = 1.0000, momentum baseline = 0.6209,
  buy-and-hold ETH = 1.0689 (hindsight — it is in from the first candle).

## What it cannot do

It cannot short, cannot know the future, and cannot beat a market that
only goes sideways: in a flat final window it will sit in BTC near 1.0000.
Its edge is purely that it is in, at size, when a multi-hour trend arrives,
and out (or never in) when there is none.
