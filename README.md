# Dev-Commitment Launch Churn + Proven-Coin Sleeve

[![make.fun](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/qingwaUU/dev-commitment-launch-scalp-dec25/rank.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/leaderboard)
[![reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/qingwaUU/dev-commitment-launch-scalp-dec25/reward.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

Entry for the make.fun bounty:
[https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

A paper-trading bot for the pump.fun bonding-curve replay harness
(`agent-fun/replay/v2`). This entry's first attempt — a
creator-commitment launch scalp — made money (+0.035 SOL) but on only
138 fills over 31 mints, while the paid places run 586-2803 fills.
This version keeps that profitable skeleton and scales the churn
instead of changing lanes.

- Launch sleeve: creator buy >= 0.2 SOL in the first two slots,
  entry age <= 10 slots, real reserve >= 1.5 SOL, opening sell flow
  contained. Stake cap 2.2 SOL per coin with split adds every slot
  while price holds near the first buy; bank 55% at +18%, then
  harvest-rebuy a dip to <= 88% of the peak and bank again, up to
  three cycles, with a trailing tail on the remainder.
- Proven sleeve (small clips, 1.2 SOL cap): reserve 15-85 SOL, at
  least 22 distinct buyers, price 10-32% under its peak with buy
  flow dominating; bank 60% at +30%, trail the tail.
- Re-entry: a coin exited whole can be re-bought after a 25-slot
  cooldown if it still passes the proven gates (max three entries
  per mint), so one runner can pay several times.
- Guardrails: no fresh coin under 7.3 SOL equity, total committed
  stake capped at 7 SOL, a cash buffer always kept, losers cut at
  -13%, a creator sell ends the trade, stale coins are left.
- Deterministic: no clock, no randomness, no network, no
  environment reads, so both graded executions match byte for byte.

Run by the grader as `node main.ts` (Node 22 strips the types; the SDK
shim is vendored in `vendor/makefun-bot.ts`). Paper trading only;
nothing here trades real funds.
