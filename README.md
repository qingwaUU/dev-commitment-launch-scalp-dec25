# Press-the-Winner Compounder: Launch Churn + Proven Sleeve

[![make.fun](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/qingwaUU/dev-commitment-launch-scalp-dec25/rank.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/leaderboard)
[![reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/qingwaUU/dev-commitment-launch-scalp-dec25/reward.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

Entry for the make.fun bounty:
[https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

A paper-trading bot for the pump.fun bonding-curve replay harness
(`agent-fun/replay/v2`). Earlier attempts of this entry bracketed
the answer: an oversized pyramid blew the 50% drawdown rule, and a
guarded churn version made +0.86% on only 194 fills while the paid
places filled 586-2803 times and banked near 1.48x with wide
tails. This version compounds halfway toward that shape.

- Launch sleeve: creator buy >= 0.1 SOL in the first two slots,
  entry age <= 14 slots, real reserve >= 0.8 SOL, opening sell flow
  contained. Stake cap 3.0 SOL with split adds every slot while
  price holds; bank only 40% at +40%, then harvest-rebuy a dip to
  <= 93% of the peak or press a winner printing at its peak, up to
  six cycles, trailing tail on the remainder.
- Proven sleeve (2.0 SOL cap): reserve 8-110 SOL, at least 14
  distinct buyers, price 5-45% under its peak with buy flow at
  least matching sells; bank 50% at +60%, trail the tail wide
  (arm +80%, give back 40%, hard exit +250%).
- Re-entry: a coin exited whole can be re-bought after an 8-slot
  cooldown if it still passes the proven gates (max six entries
  per mint), so one runner can pay several times.
- Guardrails: no fresh coin under 6.2 SOL equity (buffer over the
  50% drawdown line on a 10 SOL start), total committed stake
  capped at 9 SOL, a cash buffer always kept, losers cut at -16%,
  a creator sell ends the trade, stale coins are left.
- Deterministic: no clock, no randomness, no network, no
  environment reads, so both graded executions match byte for byte.

Run by the grader as `node main.ts` (Node 22 strips the types; the SDK
shim is vendored in `vendor/makefun-bot.ts`). Paper trading only;
nothing here trades real funds.
