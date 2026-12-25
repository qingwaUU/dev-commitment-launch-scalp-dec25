# Dev-Commitment Launch Scalp with Runner Tail

[![make.fun](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/qingwaUU/dev-commitment-launch-scalp-dec25/rank.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/leaderboard)
[![reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/qingwaUU/dev-commitment-launch-scalp-dec25/reward.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

Entry for the make.fun bounty:
[https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

A paper-trading bot for the pump.fun bonding-curve replay harness
(`agent-fun/replay/v2`). It only touches launches where the creator put
at least 0.3 SOL into the create slot and the curve already holds at
least 2 SOL of real reserve within the first few slots — dev commitment
plus an immediate crowd, while the price is still near the open.

- Buys what the per-reply cap allows (1% of real reserve), then adds in
  tranches while the price holds near the last buy.
- Scalps 60% of the position at +15% within a short deadline; the rest
  rides as a tail with a wide trailing stop, a hard take-profit, and
  pyramid adds only into proven runners.
- Cuts losers at -15%, exits when the creator sells, never re-enters a
  coin, and stops opening new positions if equity falls under 7 SOL.
- Deterministic: no clock, no randomness, no network, no environment
  reads, so both graded executions match byte for byte.

Run by the grader as `node main.ts` (Node 22 strips the types; the SDK
shim is vendored in `vendor/makefun-bot.ts`).

On the published dev window this scored about +0.035 SOL net PnL over
31 coins with 3.7% max drawdown, meeting the round-trip and drawdown
guardrails. Paper trading only; nothing here trades real funds.
