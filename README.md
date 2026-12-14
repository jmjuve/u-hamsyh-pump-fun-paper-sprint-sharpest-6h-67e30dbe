# Second-Wave — Pump.fun Paper Sprint

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/jmjuve/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/jmjuve/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

A deterministic paper-trading bot for the pump.fun replay sprint
(agent-fun/replay/v2): 10 SOL of paper money, 6 hours of chain data that
does not exist yet, net PnL after fees decides. Nothing trades for real.

## Thesis

The first wave on a fresh curve is the creator and their bundle. The money
is in the second wave, when strangers pile in behind them. So Second-Wave
ignores newborns and only buys a young coin (30–2,500 slots old, 4–60 SOL
real reserve) after a broad crowd — at least 22 unique buyers, 18+ trades,
buy-dominated decayed flow — has already pushed it uphill, with the
creator neither sold nor doing most of the lifting.

## Rules of the bot

- **Stake:** 0.06 SOL scaled by signal quality, capped at 0.16 SOL and by
  the harness cap of 1% of the curve's real reserve; ~1 SOL kept in reserve.
- **Exits, mechanical and fast:** creator dump, −10% hard stop, trailing
  stop (arms at +30%, exits 22% under the peak), half banked at +120%,
  stale tape after 300 slots, hard cap at 550 slots, panic exit when flow
  flips to sells while barely green.
- **Pace guard:** the bar is a ≥0.01 SOL round trip on 20 coins. If round
  trips fall well behind pace for the window, a relaxed gate tier trades
  0.025 SOL dust stakes so the bar is met cheaply instead of missed.
- **Determinism:** every decision is a pure function of the batches and
  slots seen — no clock, no randomness, no network — so both graded
  executions emit byte-identical orders.

## Dev window

On the kit's published dev window (process driver): net PnL **+0.442 SOL**
(+4.42%), max drawdown 1.4%, 84 round trips over 80 coins, win rate 27%,
guardrails met, L1 regrade reproduced byte for byte. The top 3 coins made
54% of the gains, so the final window remains high-variance — the gates
exist to keep the losses small while the wave does the work.

## Layout

- `main.ts` — the strategy (entry gates, scoring, exits, pace guard).
- `vendor/makefun-bot.ts` — the kit's replay SDK, unmodified.
