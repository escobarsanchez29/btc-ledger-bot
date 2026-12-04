# STRATEGY.md — BTC Ledger bot

## Idea in one paragraph

This bot only rides a trend when **all three assets agree it is real**, and otherwise
sits in BTC. Most 15-minute moves in ETH/BTC, SOL/BTC and RAY/BTC are noise; a lone
asset spiking 1% above its moving average is usually a bounce, not a trend. Requiring
all three to confirm at once filters out almost all false entries, which matters
because every round trip costs 0.6% in fees and the score multiplies final BTC by
(1 − worst drawdown) — churning in chop loses on both terms. When a real multi-asset
rally comes, the bot buys in and holds it to the end of the window.

## Rules

- **Signal:** per asset, the 24-candle (6-hour) simple moving average of closes.
  An asset is "in uptrend" when its close is more than **1% above** its SMA for
  **2 closes in a row**; "trend broken" when its close is more than 1% below its SMA
  for 3 closes in a row. All comparisons are exact integer arithmetic
  (`close × K` vs `SMA-sum × (10000 ± 100) / 10000`); no floats anywhere.
  Entry uses 2 confirms, not 3: in perturbed twins a single noisy candle breaking
  a 3-close streak delayed entry by 10–18 steps into the steepest part of the
  rally, losing ~1% (3 of 12 twins); 2 confirms keeps 12/12 twin wins.
- **Entry:** when an asset is in uptrend **and all three assets are in uptrend at
  the same time**, buy **30% of total holdings** in that asset. At most 90% is ever
  invested (three assets × 30%), leaving a 10% BTC buffer so no buy is ever rejected
  for insufficient BTC.
- **Exit:** when a held asset's trend breaks (3 closes >1% below its SMA), sell
  **100%** of the position — the whole position, whatever its size.
- **Otherwise:** hold, in BTC. In particular the bot never trades on a single
  candle's direction (the kit momentum baseline does that and scores 0.62 on
  practice: 440 trades, 23% of equity lost to fees).
- **Minimum-bar probe:** if no trade of ours has filled by step 240 (of 288), buy
  **20%** of the relatively strongest asset (highest close vs its own SMA). This
  only exists so the entry always clears the "at least one filled trade" bar in a
  flat final window; it costs ~0.06% in fees and never fires when the trend rules
  have already traded. From step 260 it fires on any asset's line.

## What it does not do

- No mean reversion, no dip-buying, no leverage, no shorting (the harness has no
  shorts), no trailing stops and no equity drawdown guard: all of those were tested
  locally and **failed the perturbation test** — under ±0.75–1% per-candle price
  noise they triggered whipsaw exits that cost more than they saved.
- No lookahead: every decision uses only closes already seen. No randomness, no
  wall clock, no network.

## Own-ledger tracking

The bot replays the engine's fill rules on its own orders: a pending order fills at
the next line whose close is exactly `t + 15 min`, at that candle's open, with the
0.3% fee; any later line means the order was rejected and the pending state is
dropped. BTC balance and positions are therefore known exactly at every decision,
and a rejected order can never leave the bot believing it holds something it does
not. Positions are read from tracked quantities, not from a "held" flag.

## Local validation (practice window, 1–4 Dec 2026, 288 candles)

Measured with a local replay harness that mirrors the kit engine exactly
(verified: hold = 1.000000000000, momentum = final 787,967,223,127 pBTC,
drawdown 212,032 ppm — both match `grade-local` on the kit baselines).

| Test | Result |
|---|---|
| Full practice score | **1.037747 BTC** (top practice entry at discovery: 1.0083) |
| 13 rolling-origin windows (288 + 3×192 + 9×96) | **13/13 beat hold+1-trade (0.9994)**, mean 1.0107 |
| 12 perturbed twins (lognormal ±0.75%/candle) | **12/12 beat baseline**, mean 1.0314 |
| 12 perturbed twins (±1.0%/candle) | **12/12 beat baseline**, mean 1.0343 |
| 6 time-shift twins (±3–12 steps per asset) | **6/6 beat baseline**, mean 1.0361 |
| 10 noise-only windows (flat random walk) | 8/10 beat baseline, mean 0.9950, avg 0.4 trades |
| Return-inverted window (alts fall ~9%) | 1.000000, 0 trades — never fooled into buying the fall |
| Time-reversed window (rally first, then flat) | 1.000000, 0 trades |
| Rally-then-crash (−8% in last 48 steps) | 0.9473 vs 0.8613 for buy-and-hold |
| Full practice: trades / fees | 3 trades (SOL, RAY at step 231; ETH at 232), fees 0.56% of equity |

Rejected alternatives, all measured on the same harness: single-asset momentum
(score 0.62), buy-and-hold (5–6/13 windows), loose trend rules (K16–K48, band
0–50 bps: whipsaw, up to 145 trades), trailing stops 1.5–2.5% (twin win rate
3/12), equity drawdown guards 1.5–2% (twin win rate 5/12), buy 33% per asset
(better practice score but worse on the inverted window).
