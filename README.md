# Breadth Crowd-Dip Press with Profit-Lock Ladder

[![make.fun](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/qingwaUU/dev-commitment-launch-scalp-dec25/rank.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/leaderboard)
[![reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/qingwaUU/dev-commitment-launch-scalp-dec25/reward.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

Entry for the make.fun bounty:
[https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

A paper-trading bot for the pump.fun bonding-curve replay harness
(`agent-fun/replay/v2`). The first version of this entry scalped only
brand-new launches and was out within minutes (138 fills, about
+0.035 SOL on the practice board); the paid line sat near +18 SOL with
ten times the fills, so this version presses established curves for
breadth, size and hold time instead.

- Entry: real reserve inside an 8-90 SOL band, at least 16 distinct
  buyers, price dipped 7-38% under its peak (or pressing the peak on
  heavy inflow), and recent buy flow dominating sell flow.
- Vetoes: a creator dump of 0.5 SOL or more, or one buyer holding over
  38% of lifetime buy volume, blocks entry and ends a held trade.
- Sizing: clip adds every couple of slots under the per-reply cap,
  compounding up to 3 SOL per coin while the crowd keeps buying,
  across as many concurrent coins as the position cap allows.
- Exits: bank 45% at +70%, let the rest run behind a trailing stop
  armed at +90% (32% giveback) with a +350% hard take profit, cut
  losers at -20%, long time and staleness stops, re-entry after a
  cooldown when a curve dips again with its crowd intact.
- Guardrail: no fresh entries once equity falls under 4.6 SOL.
- Deterministic: no clock, no randomness, no network, no environment
  reads, so both graded executions match byte for byte.

Run by the grader as `node main.ts` (Node 22 strips the types; the SDK
shim is vendored in `vendor/makefun-bot.ts`). Paper trading only;
nothing here trades real funds.
