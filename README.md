# Proven-Coin Winner Pyramid with Fast Capital Recycle

[![make.fun](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/qingwaUU/dev-commitment-launch-scalp-dec25/rank.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/leaderboard)
[![reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/qingwaUU/dev-commitment-launch-scalp-dec25/reward.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

Entry for the make.fun bounty:
[https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

A paper-trading bot for the pump.fun bonding-curve replay harness
(`agent-fun/replay/v2`). The paid ten on the practice board banked
+28 to +105 SOL on 441-1762 fills; this entry's first attempt made
about +0.035 SOL on 138 fills, so this version trades proven coins
at full clip size with fast turnover instead of scalping launches.

- Entry: real reserve 15-85 SOL, at least 22 distinct buyers, a
  10-32% dip under the peak with buy flow dominating (or a near-peak
  press on heavy inflow); creator dumps and single-buyer
  concentration veto entry.
- Sizing: full per-order clips (1% of reserve), pyramided only into
  positions already in profit, with a second same-batch clip once a
  position is up 20%, up to 4.2 SOL per coin. Losing positions never
  receive new capital.
- Exits: bank 80% at +60% so capital recycles into the next proven
  coin, trail the tail, cut losers at -15%, leave stale coins, and
  re-enter a still-proven curve after a short cooldown.
- Guardrail: no fresh entries once equity falls under 5.2 SOL, and a
  small cash buffer is kept uncommitted at all times.
- Deterministic: no clock, no randomness, no network, no environment
  reads, so both graded executions match byte for byte.

Run by the grader as `node main.ts` (Node 22 strips the types; the SDK
shim is vendored in `vendor/makefun-bot.ts`). Paper trading only;
nothing here trades real funds.
