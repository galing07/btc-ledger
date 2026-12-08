# BTC Ledger — strategy

A range-breakout rider: it stays flat in chop, buys alts on a confirmed breakout against
BTC, and rides the trend with a wide trailing stop. The score is final BTC times one minus
the worst drawdown, so both legs matter — a big final BTC means nothing if a deep drawdown
multiplies it away, and a shallow drawdown means nothing if the bot never trades.

## The market, as the practice window shows it

The practice window (Dec 1–4, 2026, 288 fifteen-minute steps) was flat chop for two and a
half days, then a sharp 12-hour alt rally: ETH +9.5%, SOL +7.1%, RAY +9.9% against BTC,
while BTC itself fell 11% in USD. The three assets move together against BTC (BTC-quoted
return correlations 0.5–0.8), so a breakout in one usually means a breakout in all. The
naive momentum baseline whipsawed through the chop — 440 trades, 0.23 BTC in fees, score
0.62. A fast EMA trend follower (v2) still lost money in the chop: RAY, the noisiest asset
(0.46% per-candle volatility vs 0.31% for ETH), fired 22 false entries while ETH and SOL
fired none. Buy-and-hold ETH scores about 1.068 on practice; the median entry scores
1.0377; the top cluster (1.4295) is fitted DP schedules over the known practice candles —
overfit to data the final window does not share.

## The strategy

- **Entry — a confirmed range breakout.** Per asset, buy when the close breaks above the
  highest close of the previous 48 candles (12 hours) AND the 12-candle (3h) return tops
  1%. A real move out of its range, not chop noise. On the practice window this fires zero
  times in chop for ETH and SOL.
- **RAY needs a broad breakout.** RAY's chop spikes are idiosyncratic (it still fires 9
  false signals in chop on this entry rule), while a real rally is broad. So RAY only
  enters when ETH or SOL is breaking out at the same time. Removing that filter drops the
  practice score from 1.0484 to 1.0172; excluding RAY entirely drops it to 1.0363.
- **Size — 40% per asset, up to 100% deployed.** Each buy is 40% of total holdings (20%
  fallback when the cap or the free BTC blocks 40%). A broad breakout may deploy all of it:
  on the practice rally the bot bought ETH 40%, SOL 40%, RAY 20% on the same step.
- **Exit — a 4% trailing stop, and nothing faster.** Sell the whole position when the close
  falls 4% below the highest close since entry. Wide enough to ride a rally's pullbacks
  instead of chopping the position up: a 1% stop scored 0.9577, a 2% stop 1.0152, a 4% stop
  1.0484. There is no fast EMA-cross exit — it was the whipsaw source in v2.
- **Guard — a 3% equity drawdown backstop.** The bot tracks its own equity (BTC balance
  plus positions at latest closes, exactly as the ledger marks them, in BigInt). If equity
  falls 3% below its peak it sells everything back to BTC and stays flat until a breakout
  re-establishes. It never triggered on the practice window; it is there for the final
  window's unknown regime.
- **Discipline.** A 4-candle cooldown after selling an asset before re-buying it. A 48-candle
  warmup before the breakout window is full. No randomness anywhere — the same candles give
  the same decisions, so the two grading runs agree.

## What it does not do

It does not trade the chop, it does not chase a single asset's spike, and it does not
overfit the practice window: the parameters sit in a flat region, not a peak. TRAIL 300–400,
MOM 100–150 bps, BREAK 24–48 candles all score 1.046–1.048. The one sharp edge is the
momentum threshold: 0.5% lets chop noise in (score 0.9953), 1.0% keeps it out.

## Verification (kit's own grader, practice window, `--driver process`)

- **Score 1.0484 BTC** — final 1.0700 BTC, worst drawdown 2.02%, 3 trades (ETH 1, SOL 1,
  RAY 1), 0 of 864 decisions rejected, fees 0.0062 BTC. L1 regrade reproduced byte for byte.
- The bot bought all three assets at the rally's first step (decided step 230, filled step
  231) and held them to the end; the equity curve sat at exactly 1.0000 for the whole chop
  phase.
- **Robustness, same bot, other windows:** reversed practice data (a downtrend) 0.9823
  with 2 trades; chop-only first half 1.0000 with 0 trades; rally-only second half 1.0484;
  flat data 1.0000 with 0 trades. It loses little when the market falls and nothing when
  it goes nowhere.
- Determinism: two `grade-local` runs gave identical decisions (L1 regrade reproduced byte
  for byte).
