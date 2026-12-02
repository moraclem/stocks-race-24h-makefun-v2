# Momentum Leg Rider

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/moraclem/stocks-race-24h-makefun-v2/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/moraclem/stocks-race-24h-makefun-v2/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A causal cross-asset momentum bot for the [stocks-race-24h bounty](https://make.fun/bounty/stocks-race-24h-20261202-0400): it races four tokenized stocks (NVDAX, QQQX, SPYX, TSLAX) for 24 hours, long only, from $1,000 USDC.

## Strategy in words

Ride a directed momentum leg, in stages, and let the exits do the work.

- **Enter strength, not noise.** A name is bought only when its 60-minute return clears 0.4% with at least 0.1 efficiency (the move is directed, not chop), its 30-minute return clears both 0.2% and one standard deviation of its own recent 30-minute returns, its 240-minute return is positive, and its close sits above its 120-minute EMA.
- **Pyramid the leg.** First tranche 20% of equity, then up to two adds of 15% each while the 30-minute return stays positive — at most 50% of equity per name, at most three names, ranked by 60-minute return.
- **Bank the leg in stages.** A third of the position is sold at +1.2%, half of what remains at +2.0%, half of what remains at +2.5%. The rest rides a trailing stop.
- **Ratchet the stop.** Once a leg is more than 1% in profit, the trailing stop tightens from 1.2% to 0.6% off the peak, so a leg that turns is banked instead of given back. A hard stop sits 2% under the average entry.
- **Veto lone bounces.** No fresh entry is taken while *any* asset's 240-minute return is below −0.1%: a single name bouncing inside a falling market is not a leg. After a full exit, a name rests 15 bars before it can be re-entered.
- **Nothing but the bars.** No clock, no environment, no randomness, no network. Every decision is a pure function of the bars seen so far, so two runs produce byte-identical action logs.

## Verified results (kit `grade-local`, process driver, dev window)

- Net PnL **+$20.69** (entry 1 made +$17.78; the +10% bar is $19.56)
- Trades **21** (guardrail: ≥ 20; the final flatten does not count)
- Win rate 75%, max drawdown **0.62%** (guardrail: ≤ 25%)
- Fees $4.06; net PnL at 2× fees **+$16.61**
- Deterministic: the kit runs the bot twice and the action logs match
  byte for byte (`l1.reproduced: true`)
- Held-out slices (same strategy, fresh start per slice): first 12h
  +$19.63, second 12h $0.00 (no entry — the market-regime veto held);
  rolling 6h slices +$1.10 / −$3.55 / $0.00 / $0.00. The −$3.55 slice
  is the second 6h block starting mid-rally: a fresh start there chases
  the top of the move. The 12h worst slice meets the ≥ $0 target.

## How to run

The bot speaks `agent-fun/bars-replay/v1` on stdin/stdout via the vendored
SDK shim (`vendor/makefun-bars.ts`, a byte-identical copy of the kit's shim):

```sh
node main.ts
```

Grade locally with the kit:

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```
