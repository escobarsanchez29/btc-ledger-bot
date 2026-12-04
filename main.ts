// BTC Ledger bot: strict multi-asset trend rider (see STRATEGY.md).
//
// Rules it plays by (agent-fun/btc-ledger/v1): one 15-minute candle per line, quoted in BTC,
// assets ETH, SOL, RAY in that order; answer hold / buy N / sell N (N whole percent, 20-100
// of total holdings); an order fills at the asset's next candle open with a 0.3% fee.
// Score = final BTC x (1 - worst drawdown). At least one filled trade is required to rank.
//
// The bot:
//   - Rides a trend only when ALL THREE assets confirm it: each asset's close above its
//     24-candle SMA by at least 1% for 2 closes in a row. It buys 30% of total holdings
//     per asset (90% invested at most, 10% BTC buffer) and holds until the trend breaks
//     (close below SMA by 1% for 3 closes), then sells the whole position.
//   - In flat or choppy markets it stays in BTC: no trade is better than a whipsawed one.
//   - Guarantees the one-trade bar: if nothing has filled by step 240 it buys 20% of the
//     relatively strongest asset (highest close vs its SMA), so the entry is always eligible.
//
// Exactness: every price and amount is a BigInt; signal comparisons are integer arithmetic
// (close*K vs SMA-sum scaled by 10000 + band). No randomness, no clock, no network, no
// floating point anywhere in the decision path, so two runs give byte-identical answers.
//
// Own-ledger tracking: the bot replays the engine's fill rules on its own orders so it always
// knows its BTC balance and positions exactly. A pending order fills at the next line whose
// close is exactly t + 15 minutes; any later line means the order was rejected (no candle)
// and the pending state is dropped. Positions are read from the tracked quantities, so a
// rejected order can never leave the bot believing it holds something it does not.

const STEP_MS = 15 * 60_000;
const K = 24; // SMA length, in 15-minute candles (6 hours)
const BAND_BPS = 100; // 1% above/below the SMA to call a trend
const ENTRY_CONFIRM = 2; // consecutive closes beyond the band to enter (2, not 3: a
// single noisy candle breaking a 3-streak delayed entry by ~10-18 steps in perturbed
// twins, losing ~1% in a steep rally; 2 keeps 12/12 twin wins)
const EXIT_CONFIRM = 3; // consecutive closes beyond the band to exit (slower exit
// avoids whipsawing out of a rally on one noisy candle)
const BUY_PCT = 30; // percent of total holdings per asset on entry
const PROBE_STEP = 240; // step from which the minimum-bar probe may fire
const PROBE_LATE_STEP = 260; // step from which the probe fires on any asset's line
const PROBE_PCT = 20;
const ASSETS = ['ETH', 'SOL', 'RAY'];
const HOLD = '{"action":"hold"}\n';

/** One asset's state. */
function newAsset() {
  return {
    closes: [], // last K closes, BigInt
    streakUp: 0,
    streakDn: 0,
    up: false, // confirmed uptrend flag (streakUp >= CONFIRM)
    qty: 0n,
    latest: 0n,
    pending: null, // { side, spend, qty, t } | null
  };
}

const assets = new Map(ASSETS.map((a) => [a, newAsset()]));
let btc = 10n ** 12n; // pBTC
let t0 = -1; // close time of the first line: step 0
let filledTrade = false; // a buy or sell of ours has filled

function afterFee(x) {
  return (x * 9970n) / 10000n;
}

/** Total holdings E: BTC balance plus every position at its latest close, no fee. */
function equity() {
  let e = btc;
  for (const a of ASSETS) {
    const s = assets.get(a);
    if (s.qty > 0n) e += (s.qty * s.latest) / (10n ** 12n);
  }
  return e;
}

/** Apply (or drop) this asset's pending order against the line just read. */
function applyPending(s, cd) {
  const p = s.pending;
  if (p === null) return;
  s.pending = null;
  if (cd.t !== p.t + STEP_MS) return; // no candle at the next step: rejected, nothing changed
  if (p.side === 'buy') {
    const q = (afterFee(p.spend) * (10n ** 12n)) / cd.o;
    if (q === 0n) return; // zero quantity at the fill: rejected, no BTC taken
    btc -= p.spend;
    s.qty += q;
    filledTrade = true;
  } else {
    const gross = (p.qty * cd.o) / (10n ** 12n);
    btc += afterFee(gross);
    s.qty -= p.qty;
    filledTrade = true;
  }
}

/** This asset's close relative to its SMA: close*K*10000 / sum, as a compared fraction. */
function marginNum(s) {
  if (s.closes.length < K) return null;
  let sum = 0n;
  for (const c of s.closes) sum += c;
  return { num: s.latest * BigInt(K) * 10000n, den: sum };
}

/** True when asset `a` has the highest close-vs-SMA margin of the assets with a full window. */
function isStrongest(asset) {
  const mine = marginNum(assets.get(asset));
  if (mine === null) return false;
  for (const a of ASSETS) {
    if (a === asset) continue;
    const other = marginNum(assets.get(a));
    if (other === null) continue;
    // mine.num/mine.den < other.num/other.den  <=>  mine.num*other.den < other.num*mine.den
    if (mine.num * other.den < other.num * mine.den) return false;
  }
  return true;
}

function decide(line) {
  let c;
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !ASSETS.includes(asset) ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  if (t0 === -1) t0 = t;
  const step = Math.round((t - t0) / STEP_MS);
  const s = assets.get(asset);
  const o = BigInt(open);
  const k = BigInt(close);

  applyPending(s, { t, o });
  s.latest = k;
  s.closes.push(k);
  if (s.closes.length > K) s.closes.shift();

  const E = equity();

  // Trend signal over the last K closes (current close included).
  if (s.closes.length >= K) {
    let sum = 0n;
    for (const cl of s.closes) sum += cl;
    const up = k * BigInt(K) * 10000n > sum * BigInt(10000 + BAND_BPS);
    const dn = k * BigInt(K) * 10000n < sum * BigInt(10000 - BAND_BPS);
    if (up) {
      s.streakUp += 1;
      s.streakDn = 0;
    } else if (dn) {
      s.streakDn += 1;
      s.streakUp = 0;
    } else {
      s.streakUp = 0;
      s.streakDn = 0;
    }
    s.up = s.streakUp >= ENTRY_CONFIRM;

    if (s.qty > 0n) {
      // Holding: exit the whole position when the trend breaks.
      if (s.streakDn >= EXIT_CONFIRM && s.pending === null) {
        s.pending = { side: 'sell', spend: 0n, qty: s.qty, t };
        return '{"action":"sell","pct":100}\n';
      }
      return HOLD;
    }
    // Not holding: enter only when this asset confirms AND all three agree.
    if (s.up && s.pending === null) {
      let agree = 0;
      for (const a of ASSETS) if (assets.get(a).up) agree += 1;
      if (agree >= 3) {
        const spend = (E * BigInt(BUY_PCT)) / 100n;
        let waiting = 0n;
        for (const a of ASSETS) {
          const p = assets.get(a).pending;
          if (p !== null && p.side === 'buy') waiting += p.spend;
        }
        if (spend > 0n && spend <= btc - waiting) {
          s.pending = { side: 'buy', spend, qty: 0n, t };
          return `{"action":"buy","pct":${BUY_PCT}}\n`;
        }
      }
    }
  }

  // Minimum-bar probe: with no filled trade late in the run, buy 20% of the relatively
  // strongest asset so the entry is prize-eligible; from PROBE_LATE_STEP on, any asset.
  if (!filledTrade && step >= PROBE_STEP && s.qty === 0n && s.pending === null) {
    let waiting = 0n;
    for (const a of ASSETS) {
      const p = assets.get(a).pending;
      if (p !== null && p.side === 'buy') waiting += p.spend;
    }
    const spend = (E * BigInt(PROBE_PCT)) / 100n;
    if (spend > 0n && spend <= btc - waiting && (step >= PROBE_LATE_STEP || isStrongest(asset))) {
      s.pending = { side: 'buy', spend, qty: 0n, t };
      return `{"action":"buy","pct":${PROBE_PCT}}\n`;
    }
  }

  return HOLD;
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r" stays inside its line,
 * an empty line is a line, and a last line with no newline is yielded too. Each is answered
 * before the next is read on.
 */
async function* stdinLines() {
  let rest = Buffer.alloc(0);
  for await (const chunk of process.stdin) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out per line in, in lockstep.
  if (!process.stdout.write(decide(line))) await new Promise((resolve) => process.stdout.once('drain', resolve));
}
