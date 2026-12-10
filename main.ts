// BTC Ledger bot: confirmed multi-asset trend follower (see STRATEGY.md).
//
// Idea: the score is final BTC times (1 - worst drawdown), so a trade must
// earn more than it risks. Fifteen-minute noise is ~0.4% a candle and a round
// trip costs 0.6% in fees, so one-candle momentum (the house baseline) loses
// by whipsaw: 440 trades, score 0.62 on the practice window. This bot only
// trades when a move is big, slow and shared: a 12-candle rise of at least
// 1% (ROC >= 100 bps) with the fast EMA above the slow EMA, and at least one
// other asset rising 1% over the same 12 candles (a market-wide move, not
// one asset's noise). It buys 50% of total holdings per asset (at most two
// assets fit: 50% + 50%), and sells everything when the fast EMA falls back
// below the slow EMA, then waits 4 candles before re-buying that asset.
// On the practice window it makes 2 trades, stays flat through the two
// choppy days (score 1.0000 there) and rides the day-3 surge: score 1.0501,
// final 1.0725 BTC, worst drawdown 2.09%.
//
// All arithmetic is integer (BigInt): prices are pBTC per unit, quantities
// 10^-12 units, the fee 30 bps. The bot keeps an exact shadow ledger of the
// replay engine (BTC balance, quantities, pending orders, latest closes), so
// its total-holdings figure and its affordability checks match the engine
// exactly. No randomness, no clock, no network: the same lines always give
// the same answers.
//
// Protocol (agent-fun/btc-ledger/v1): one JSON candle per line on stdin,
// one JSON decision per line on stdout, in lockstep. A buy or sell is a
// whole percent of total holdings, 20 to 100. Anything not well formed
// counts as a hold. The grader runs `node /bot/main.ts` with this directory
// mounted at /bot. One file, no import, erasable TypeScript.

const STEP_MS = 15 * 60_000;
const PBTC = 10n ** 12n;
const START_PBTC = PBTC;
const FEE_NUM = 9970n;
const FEE_DEN = 10000n;
const UNIVERSE = ['ETH', 'SOL', 'RAY'] as const;

// Strategy parameters (chosen on the practice window, in a flat region:
// ROC 100-150 bps, fast EMA 6-8, slow EMA 24-32 all give the same score).
const FAST_N = 6; // fast EMA period, candles
const SLOW_N = 24; // slow EMA period, candles
const ROC_N = 12; // ROC lookback, candles
const ROC_ENTRY_BPS = 100n; // buy only on a >=1% rise over ROC_N candles
const CONFIRM_BPS = 100n; // at least one other asset must also rise >=1%
const BUY_PCT = 50; // percent of total holdings per buy
const SELL_PCT = 100; // percent of total holdings per sell (whole position)
const COOLDOWN = 4; // candles to wait before re-buying an asset just sold

const HOLD = { action: 'hold' } as const;

const afterFee = (x: bigint): bigint => (x * FEE_NUM) / FEE_DEN;
const valueOf = (qty: bigint, price: bigint): bigint => (qty * price) / PBTC;

interface AssetState {
  closes: bigint[]; // closes seen, oldest first
  emaFast: bigint | null;
  emaSlow: bigint | null;
  qty: bigint; // units held, 10^-12 units
  pending: { side: 'buy' | 'sell'; amount: bigint; t: number } | null;
  latest: bigint; // latest close, pBTC per unit
  cool: number; // candles left before this asset may be bought again
}

const state = new Map<string, AssetState>();
for (const a of UNIVERSE) {
  state.set(a, { closes: [], emaFast: null, emaSlow: null, qty: 0n, pending: null, latest: 0n, cool: 0 });
}
let btc = START_PBTC; // BTC balance, pBTC

/** Total holdings: BTC balance plus every position at its latest close. */
function equity(): bigint {
  let e = btc;
  for (const s of state.values()) if (s.qty > 0n) e += valueOf(s.qty, s.latest);
  return e;
}

/** ROC over ROC_N candles, in basis points, or null while history is short. */
function rocBps(a: string): bigint | null {
  const h = state.get(a)!.closes;
  if (h.length <= ROC_N) return null;
  const now = h[h.length - 1]!;
  const then = h[h.length - 1 - ROC_N]!;
  return (now * 10000n) / then - 10000n;
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r"
 * stays inside its line (the replay never sends one), an empty line is a
 * line, and a last line with no newline is yielded too. Each is answered
 * before the next is read on.
 */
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

/**
 * The decision for one candle line. A line it cannot read (never sent by
 * the replay: not JSON, a price that is not a U64 decimal of at most 20
 * digits) is answered hold, so it stays in lockstep whatever comes.
 */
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
    !UNIVERSE.includes(asset as (typeof UNIVERSE)[number]) ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const a = asset as string;
  const s = state.get(a)!;
  const o = BigInt(open);
  const k = BigInt(close);
  const tt = t as number;

  // 1. The order decided on this asset's previous line filled at this
  // candle's open when this is the very next step (t == pending.t + 15
  // minutes). A later line means the order was rejected (no candle) and
  // nothing changed. Either way the pending order is settled now.
  const pend = s.pending;
  if (pend !== null) {
    if (tt === pend.t + STEP_MS) {
      if (pend.side === 'buy') {
        const q = (afterFee(pend.amount) * PBTC) / o;
        if (q > 0n) {
          btc -= pend.amount;
          s.qty += q;
        }
      } else {
        const gross = valueOf(pend.amount, o);
        btc += afterFee(gross);
        s.qty -= pend.amount;
      }
    }
    s.pending = null;
  }

  // 2. Update the latest close, the history and the EMAs (integer EMA:
  // ema = (ema * (N - 1) + close) / N, all values positive). The cooldown
  // counts down one candle per line of this asset.
  s.latest = k;
  s.closes.push(k);
  if (s.cool > 0) s.cool -= 1;
  if (s.emaFast === null) {
    s.emaFast = k;
    s.emaSlow = k;
  } else {
    s.emaFast = (s.emaFast * BigInt(FAST_N - 1) + k) / BigInt(FAST_N);
    s.emaSlow = (s.emaSlow * BigInt(SLOW_N - 1) + k) / BigInt(SLOW_N);
  }

  const E = equity();
  const held = s.qty > 0n;
  const r = rocBps(a);

  // 3. Exit: the trend is over when the fast EMA falls below the slow EMA.
  // Sell the whole position (100% of total holdings covers it), then wait
  // COOLDOWN candles before this asset may be bought again, so a whipsaw
  // cannot flip the bot straight back into the same dead trend.
  if (held) {
    if (s.emaFast < s.emaSlow) {
      const want = (E * BigInt(SELL_PCT)) / 100n;
      const q = (want * PBTC) / k;
      if (q > 0n) {
        const left = s.qty;
        s.pending = { side: 'sell', amount: q >= left ? left : q, t: tt };
        s.cool = COOLDOWN;
        return { action: 'sell', pct: SELL_PCT };
      }
    }
    return HOLD;
  }

  // 4. Entry: fast EMA above slow EMA, a >=1% rise over the last 12
  // candles, and at least one other asset rising >=1% over the same
  // window (a shared move, not one asset's noise). Blocked while the
  // asset is cooling down from a just-closed exit.
  if (s.cool > 0) return HOLD;
  if (r === null || s.emaFast <= s.emaSlow || r < ROC_ENTRY_BPS) return HOLD;
  let confirmed = false;
  for (const other of UNIVERSE) {
    if (other === a) continue;
    const ro = rocBps(other);
    if (ro !== null && ro >= CONFIRM_BPS) {
      confirmed = true;
      break;
    }
  }
  if (!confirmed) return HOLD;
  const want = (E * BigInt(BUY_PCT)) / 100n;
  let waiting = 0n;
  for (const st of state.values()) {
    if (st.pending !== null && st.pending.side === 'buy') waiting += st.pending.amount;
  }
  if (want > 0n && want <= btc - waiting) {
    s.pending = { side: 'buy', amount: want, t: tt };
    return { action: 'buy', pct: BUY_PCT };
  }
  return HOLD;
}

for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out
  // per line in, in lockstep.
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
