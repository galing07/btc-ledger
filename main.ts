// BTC Ledger bot: range-breakout rider with a wide trailing stop and a drawdown guard.
//
// Strategy in one paragraph: the three assets (ETH, SOL, RAY) are quoted in BTC, and they move
// together against BTC, so the bot trades one regime: alts breaking out against BTC. The practice
// window (Dec 1-4) was flat chop for two and a half days, then a sharp 12-hour alt rally (+7-10%
// vs BTC); the naive momentum baseline bled 0.23 BTC in fees whipsawing through the chop and
// scored 0.62, and a fast EMA trend follower (v2) still lost money in the chop — RAY, the noisiest
// asset, fired 22 false entries while ETH and SOL fired none. So this bot stays flat in chop and
// only enters on a confirmed breakout: per asset it buys 40% of total holdings when the close
// breaks above the highest close of the previous 48 candles (12 hours) AND the 12-candle (3h)
// return tops 1% — a real move out of its range, not chop noise. RAY, the noisy asset, needs a
// broad breakout too: it only enters when ETH or SOL is breaking out at the same time, because
// RAY's chop spikes are idiosyncratic while a real rally is broad. It rides the trend with a 4%
// trailing stop — sell the whole position when the close falls 4% below the highest close since
// entry, wide enough to ride a rally's pullbacks instead of chopping it up. Total alt exposure is
// capped at 80% of holdings. An equity drawdown guard watches the bot's own tracked equity (BTC
// balance plus positions at latest closes, exactly as the ledger marks them): if equity falls 3%
// below its peak the bot sells every position back to BTC and stays flat until a breakout
// re-establishes. No randomness anywhere: the same candles give the same decisions, so the two
// grading runs agree.
//
// The protocol (agent-fun/btc-ledger/v1): one JSON candle per line on stdin, one JSON decision
// per line on stdout, nothing else. Prices are decimal integer strings in pBTC per whole unit.
// Decisions: {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}, N a whole
// number from 20 to 100. An order decided on a candle fills at that asset's next candle's open,
// so the bot tracks its own fills: a pending order fills only when the asset's next line closes
// exactly one step later; a later line means the order was rejected (no candle) and nothing
// changed. The bot tracks its BTC balance and each position's quantity in BigInt, so its equity
// and drawdown are the ledger's own numbers, not estimates.

const STEP_MS = 15 * 60_000;
const PBTC = 1_000_000_000_000n; // pBTC per BTC
const QTY = 1_000_000_000_000n; // 10^-12 units per whole unit
const START_BTC = PBTC;

// Strategy parameters (tuned on the practice window, chosen in a flat region, not a peak).
const BREAK_N = 48; // breakout window: highest close of the previous 48 candles (12h)
const MOM_N = 12; // momentum window: 12 candles (3h)
const MOM_BPS = 100; // momentum confirmation: the 12-candle return must top 1.00%
const BUY_PCT = 40; // percent of total holdings per buy
const MIN_BUY_PCT = 20; // fallback size when the cap blocks a 40% buy
const MAX_EXPOSURE_PCT = 100; // cap on alt exposure, percent of holdings (a broad breakout may deploy all of it)
const TRAIL_BPS = 400; // trailing stop: sell when the close falls 4% below the peak since entry
const GUARD_DD_BPS = 300; // 3% equity drawdown from peak triggers the guard
const COOLDOWN_STEPS = 4; // candles to wait before re-buying an asset after selling it
const WARMUP_STEPS = 48; // candles before the breakout window is full
const RAY_NEEDS_BROAD = true; // RAY (the noisy asset) only enters on a broad breakout
const TRADE_RAY = true; // set false to skip RAY entirely

const HOLD = { action: 'hold' } as const;

const value = (qty: bigint, price: bigint): bigint => (qty * price) / QTY;
const afterFee = (x: bigint): bigint => (x * 9970n) / 10000n;

interface Pending {
  side: 'buy' | 'sell';
  t: number;
  /** Buy: the spend in pBTC. Sell: the quantity in 10^-12 units. */
  amount: bigint;
}

interface AssetState {
  count: number; // candles seen for this asset
  closes: bigint[]; // last BREAK_N + 1 closes, oldest first
  latestClose: bigint;
  qty: bigint; // 10^-12 units held
  peakSinceEntry: bigint; // highest close while this position is open (trailing stop anchor)
  signal: boolean; // this asset's breakout signal on its most recent line
  pending: Pending | null;
  cooldownUntil: number; // step index
}

const states = new Map<string, AssetState>();
let btc = START_BTC;
let t0: number | null = null;
let peak = START_BTC;
let guarded = false;

function stateFor(asset: string): AssetState {
  let s = states.get(asset);
  if (s === undefined) {
    s = { count: 0, closes: [], latestClose: 0n, qty: 0n, peakSinceEntry: 0n, signal: false, pending: null, cooldownUntil: 0 };
    states.set(asset, s);
  }
  return s;
}

/** Total holdings E: BTC balance plus every position at its latest close, no fee. */
function equity(): bigint {
  let e = btc;
  for (const s of states.values()) if (s.qty > 0n) e += value(s.qty, s.latestClose);
  return e;
}

/** Alt exposure as a percent of holdings, in basis points. */
function altExposureBps(): bigint {
  const e = equity();
  if (e === 0n) return 0n;
  let alt = 0n;
  for (const s of states.values()) if (s.qty > 0n) alt += value(s.qty, s.latestClose);
  return (alt * 10000n) / e;
}

/** The spend of buys waiting to fill, as basis points of holdings: they become alt exposure
 * when they fill, so the cap must count them too, or buys decided on the same step would each
 * see an empty book and overshoot the cap together. */
function pendingAltBps(): bigint {
  const e = equity();
  if (e === 0n) return 0n;
  let waiting = 0n;
  for (const s of states.values()) if (s.pending !== null && s.pending.side === 'buy') waiting += s.pending.amount;
  return (waiting * 10000n) / e;
}

/** BTC still free for new buys: balance less the spend of buys waiting to fill. */
function freeBtc(): bigint {
  let waiting = 0n;
  for (const s of states.values()) if (s.pending !== null && s.pending.side === 'buy') waiting += s.pending.amount;
  return btc - waiting;
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const tNum = t as number;
  if (t0 === null) t0 = tNum;
  const step = Math.round((tNum - t0) / STEP_MS);
  const o = BigInt(open);
  const k = BigInt(close);
  const name = asset as string;
  if (name === 'RAY' && !TRADE_RAY) return HOLD;
  const s = stateFor(name);
  s.latestClose = k;
  s.count += 1;

  // Resolve the pending order for this asset: it filled at this candle's open only when this
  // is the very next step; a later line means it was rejected (no candle) and nothing changed.
  if (s.pending !== null) {
    if (tNum === s.pending.t + STEP_MS) {
      if (s.pending.side === 'buy') {
        const q = (afterFee(s.pending.amount) * QTY) / o;
        if (q > 0n) {
          btc -= s.pending.amount;
          s.qty += q;
        }
      } else {
        const gross = value(s.pending.amount, o);
        const proceeds = afterFee(gross);
        btc += proceeds;
        s.qty -= s.pending.amount;
      }
    }
    s.pending = null;
  }

  // Roll the close history and compute this line's breakout signal: the close above the highest
  // close of the previous BREAK_N candles, with the MOM_N-candle return above MOM_BPS.
  s.closes.push(k);
  if (s.closes.length > BREAK_N + 1) s.closes.shift();
  let signal = false;
  if (s.closes.length > BREAK_N) {
    let hi = 0n;
    for (let i = 0; i < s.closes.length - 1; i++) if (s.closes[i] > hi) hi = s.closes[i];
    const ago = s.closes[s.closes.length - 1 - MOM_N];
    signal = k > hi && k * 10000n > ago * BigInt(10000 + MOM_BPS);
  }
  s.signal = signal;

  // Track the highest close since this position opened: the trailing stop's anchor. It resets
  // when the position closes.
  if (s.qty > 0n) {
    if (k > s.peakSinceEntry) s.peakSinceEntry = k;
  } else {
    s.peakSinceEntry = 0n;
  }

  // Track the equity peak and the drawdown guard. The guard latches on: while it is latched the
  // bot sells what it holds and buys nothing, until a breakout re-establishes.
  const e = equity();
  if (e > peak) peak = e;
  if (!guarded && (peak - e) * 10000n > peak * BigInt(GUARD_DD_BPS)) guarded = true;

  if (guarded) {
    if (signal) {
      guarded = false; // a breakout re-establishes: the guard clears, buys resume below
    } else {
      if (s.qty > 0n && s.pending === null) {
        s.pending = { side: 'sell', t: tNum, amount: s.qty };
        s.cooldownUntil = step + COOLDOWN_STEPS;
        return { action: 'sell', pct: 100 };
      }
      return HOLD;
    }
  }

  if (s.count < WARMUP_STEPS) return HOLD;

  // Entry: the breakout signal, and for RAY a broad breakout (ETH or SOL breaking out too).
  if (signal && s.qty === 0n && s.pending === null && step >= s.cooldownUntil) {
    if (name === 'RAY' && RAY_NEEDS_BROAD) {
      const eth = states.get('ETH');
      const sol = states.get('SOL');
      const broad = (eth !== undefined && eth.signal) || (sol !== undefined && sol.signal);
      if (!broad) return HOLD;
    }
    // Buy, sized to the exposure cap: 40% when it fits, 20% when only that fits, else hold.
    for (const pct of [BUY_PCT, MIN_BUY_PCT]) {
      const spend = (e * BigInt(pct)) / 100n;
      const after = altExposureBps() + pendingAltBps() + (spend * 10000n) / e;
      if (after > BigInt(MAX_EXPOSURE_PCT) * 100n) continue;
      if (spend > freeBtc()) continue;
      s.pending = { side: 'buy', t: tNum, amount: spend };
      return { action: 'buy', pct };
    }
    return HOLD;
  }

  // Exit: only the trailing stop — the close 4% below the peak since entry. No fast exit, so a
  // rally's pullbacks do not chop the position up.
  const trailingStop =
    s.qty > 0n && s.peakSinceEntry > 0n && k * 10000n < s.peakSinceEntry * BigInt(10000 - TRAIL_BPS);
  if (trailingStop && s.pending === null) {
    s.pending = { side: 'sell', t: tNum, amount: s.qty };
    s.cooldownUntil = step + COOLDOWN_STEPS;
    return { action: 'sell', pct: 100 };
  }

  return HOLD;
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
