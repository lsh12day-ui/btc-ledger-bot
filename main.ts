/**
 * BTC Ledger Bot v2: High-Conviction True-Volatility Trend Rotation.
 *
 * Protocol: agent-fun/btc-ledger/v1 (lockstep stdin/stdout, one JSON line out per candle line in).
 * Assets: ETH, SOL, RAY quoted in pBTC (10^-12 BTC). Zero dependencies, exact BigInt ledger.
 *
 * Key v2 upgrades over v1:
 * 1. True BTC-quoted move volatility (max(|c - prevC|, |c - o|)), eliminating the 3x-5x cross-USD
 *    high/low spread distortion documented in RULES.txt ("high = asset_USD_high / BTC_USD_low").
 * 2. Dual-regime structural breakout: accepts both broad thrusts (breadth >= 2) and high-conviction
 *    single-leader breakouts (breadth == 1 with stricter vol-normalized momentum & ER), over a
 *    60-bar (15h, adaptive from 18 bars) structural ceiling.
 * 3. High-conviction single-leader sizing (82%-95% in #1 risk-adjusted leader, tapering smoothly
 *    under portfolio drawdown >= 180/260 bps) + active leader rotation when current holding stalls.
 * 4. Three-tier profit-ratcheting trailing stop + 360 bps portfolio drawdown circuit breaker.
 */

const STEP_MS = 15 * 60_000;
const PBTC_PER_BTC = 10n ** 12n;
const QTY_PER_UNIT = 10n ** 12n;
const BPS = 10_000n;
const FEE_KEEP_BPS = 9970n;
const UNIVERSE = ['ETH', 'SOL', 'RAY'] as const;
const HOLD = { action: 'hold' } as const;

export const CFG = {
  minWarmBars: 18,
  fastEma: 10,
  slowEma: 32,
  slopeLag: 4,
  momBars: 18,
  erWindow: 18,
  donchianBars: 60,
  volBars: 14,
  minBroadBps: 160,
  broadVolMult: 5.0,
  minBroadER: 0.45,
  minSoloBps: 220,
  soloVolMult: 6.8,
  minSoloER: 0.52,
  minScore: 2.7,
  initMinStopBps: 165,
  initMaxStopBps: 245,
  initVolMult: 5.5,
  rideMinStopBps: 185,
  rideMaxStopBps: 265,
  rideVolMult: 5.2,
  paraMinStopBps: 175,
  paraMaxStopBps: 245,
  paraVolMult: 4.2,
  exitMomBps: -45,
  riskBudgetBps: 230,
  minInitPct: 82,
  maxInitPct: 95,
  ddBrakeBps: 360,
  cooldownBars: 8,
  lossCooldownBars: 14,
  rotMinScore: 3.6,
  fallbackStep: 278,
} as const;

export interface CandleInput {
  asset: string;
  t: number;
  o: bigint;
  h: bigint;
  l: bigint;
  c: bigint;
}

interface PendingOrder {
  asset: string;
  side: 'buy' | 'sell';
  amount: bigint;
  t: number;
}

interface AssetState {
  closes: number[];
  volBpsArr: number[];
  emaFast: number | null;
  emaSlow: number | null;
  emaSlowHist: number[];
  entryPrice: number;
  peakEntry: number;
  cooldown: number;
}

interface SignalEval {
  ok: boolean;
  score: number;
  volBps: number;
  momBps: number;
}

export class TradingBot {
  btc = PBTC_PER_BTC;
  readonly qty = new Map<string, bigint>(UNIVERSE.map((a) => [a, 0n]));
  readonly latest = new Map<string, bigint>();
  pending: PendingOrder[] = [];
  peakEquity = PBTC_PER_BTC;
  trades = 0;
  stepIdx = -1;
  private lastT: number | null = null;

  readonly states = new Map<string, AssetState>(
    UNIVERSE.map((a) => [
      a,
      {
        closes: [],
        volBpsArr: [],
        emaFast: null,
        emaSlow: null,
        emaSlowHist: [],
        entryPrice: 0,
        peakEntry: 0,
        cooldown: 0,
      },
    ]),
  );

  equity(): bigint {
    let e = this.btc;
    for (const [asset, q] of this.qty) {
      if (q > 0n) {
        const px = this.latest.get(asset);
        if (px !== undefined) e += (q * px) / QTY_PER_UNIT;
      }
    }
    return e;
  }

  getVolBps(st: AssetState): number {
    const sl = st.volBpsArr.slice(-CFG.volBars);
    if (sl.length === 0) return 25;
    const avg = sl.reduce((a, b) => a + b, 0) / sl.length;
    return Math.max(14, avg);
  }

  evalSignal(asset: string): SignalEval {
    const st = this.states.get(asset);
    if (!st) return { ok: false, score: -999, volBps: 25, momBps: 0 };
    const n = st.closes.length;
    if (n < CFG.minWarmBars) return { ok: false, score: -999, volBps: 25, momBps: 0 };

    const c = st.closes[n - 1];
    if (st.emaFast === null || st.emaSlow === null || st.emaFast <= st.emaSlow || c <= st.emaFast) {
      return { ok: false, score: -999, volBps: 25, momBps: 0 };
    }
    if (n <= CFG.slopeLag || st.emaSlow <= st.emaSlowHist[n - 1 - CFG.slopeLag]) {
      return { ok: false, score: -999, volBps: 25, momBps: 0 };
    }

    const mLook = Math.min(n - 1, CFG.momBars);
    const momBps = (c / st.closes[n - 1 - mLook] - 1) * 10_000;
    const volBps = this.getVolBps(st);

    const eLook = Math.min(n - 1, CFG.erWindow);
    let sumMove = 0;
    for (let i = n - eLook; i < n; i++) {
      sumMove += Math.abs(st.closes[i] - st.closes[i - 1]);
    }
    const er = sumMove > 0 ? Math.abs(c - st.closes[n - 1 - eLook]) / sumMove : 0;

    const dLook = Math.min(n - 1, CFG.donchianBars);
    const prevHigh = Math.max(...st.closes.slice(n - 1 - dLook, n - 1));

    const breadth = UNIVERSE.filter((u) => {
      const s = this.states.get(u);
      return s !== undefined && s.emaFast !== null && s.emaSlow !== null && s.emaFast > s.emaSlow;
    }).length;

    const reqMom =
      breadth >= 2
        ? Math.max(CFG.minBroadBps, CFG.broadVolMult * volBps)
        : Math.max(CFG.minSoloBps, CFG.soloVolMult * volBps);
    const reqER = breadth >= 2 ? CFG.minBroadER : CFG.minSoloER;

    const score = (momBps / volBps) * er;
    if (momBps < reqMom || er < reqER || c < prevHigh) {
      return { ok: false, score, volBps, momBps };
    }
    return { ok: score >= CFG.minScore, score, volBps, momBps };
  }

  private settlePending(cd: CandleInput): void {
    const remaining: PendingOrder[] = [];
    for (const p of this.pending) {
      if (p.asset === cd.asset) {
        if (cd.t === p.t + STEP_MS) {
          if (p.side === 'buy') {
            const afterFee = (p.amount * FEE_KEEP_BPS) / BPS;
            const boughtQty = (afterFee * QTY_PER_UNIT) / cd.o;
            if (boughtQty > 0n) {
              const prevQ = this.qty.get(cd.asset) ?? 0n;
              this.btc -= p.amount;
              this.qty.set(cd.asset, prevQ + boughtQty);
              const st = this.states.get(cd.asset);
              if (st) {
                const fillPx = Number(cd.o);
                if (prevQ === 0n) {
                  st.entryPrice = fillPx;
                  st.peakEntry = Math.max(fillPx, Number(cd.c));
                } else {
                  const w0 = Number(prevQ);
                  const w1 = Number(boughtQty);
                  st.entryPrice = (st.entryPrice * w0 + fillPx * w1) / (w0 + w1);
                  if (Number(cd.c) > st.peakEntry) st.peakEntry = Number(cd.c);
                }
              }
              this.trades += 1;
            }
          } else {
            const st = this.states.get(cd.asset);
            const fillPx = Number(cd.o);
            const wasLoss = st !== undefined && st.entryPrice > 0 && fillPx < st.entryPrice * 1.006;
            const gross = (p.amount * cd.o) / QTY_PER_UNIT;
            const proceeds = (gross * FEE_KEEP_BPS) / BPS;
            this.btc += proceeds;
            const left = (this.qty.get(cd.asset) ?? 0n) - p.amount;
            const finalQty = left > 0n ? left : 0n;
            this.qty.set(cd.asset, finalQty);
            if (st && finalQty === 0n) {
              st.entryPrice = 0;
              st.peakEntry = 0;
              st.cooldown = wasLoss ? CFG.lossCooldownBars : CFG.cooldownBars;
            }
            this.trades += 1;
          }
        }
      } else {
        remaining.push(p);
      }
    }
    this.pending = remaining;
  }

  decideCandle(cd: CandleInput): { action: 'hold' } | { action: 'buy' | 'sell'; pct: number } {
    if (this.lastT !== cd.t) {
      this.lastT = cd.t;
      this.stepIdx += 1;
    }

    this.settlePending(cd);

    const prevClose = this.latest.get(cd.asset);
    this.latest.set(cd.asset, cd.c);

    let st = this.states.get(cd.asset);
    if (!st) {
      st = { closes: [], volBpsArr: [], emaFast: null, emaSlow: null, emaSlowHist: [], entryPrice: 0, peakEntry: 0, cooldown: 0 };
      this.states.set(cd.asset, st);
    }
    if (st.cooldown > 0) st.cooldown -= 1;

    const cNum = Number(cd.c);
    const oNum = Number(cd.o);
    const trueMove =
      prevClose !== undefined
        ? Math.max(Math.abs(cNum - Number(prevClose)), Math.abs(cNum - oNum))
        : Math.abs(cNum - oNum);
    const volBp = cNum > 0 ? (trueMove / cNum) * 10_000 : 0;

    st.closes.push(cNum);
    st.volBpsArr.push(volBp);

    const kFast = 2 / (CFG.fastEma + 1);
    const kSlow = 2 / (CFG.slowEma + 1);
    st.emaFast = st.emaFast === null ? cNum : st.emaFast * (1 - kFast) + cNum * kFast;
    st.emaSlow = st.emaSlow === null ? cNum : st.emaSlow * (1 - kSlow) + cNum * kSlow;
    st.emaSlowHist.push(st.emaSlow);

    const heldQty = this.qty.get(cd.asset) ?? 0n;
    if (heldQty > 0n && cNum > st.peakEntry) {
      st.peakEntry = cNum;
    }

    const eq = this.equity();
    if (eq > this.peakEquity) this.peakEquity = eq;
    const ddBps = this.peakEquity > 0n ? Number(((this.peakEquity - eq) * 10_000n) / this.peakEquity) : 0;

    const n = st.closes.length;
    const mLook = Math.min(n - 1, CFG.momBars);
    const momBps = mLook > 0 ? (cNum / st.closes[n - 1 - mLook] - 1) * 10_000 : 0;
    const volBps = this.getVolBps(st);

    // 1. Manage active position: 3-tier true-volatility trailing stop, trend break, DD brake, or leader rotation
    if (heldQty > 0n) {
      const peakGainBps = st.entryPrice > 0 ? ((st.peakEntry - st.entryPrice) / st.entryPrice) * 10_000 : 0;
      let trailBps: number;
      if (peakGainBps < 220) {
        trailBps = Math.min(CFG.initMaxStopBps, Math.max(CFG.initMinStopBps, CFG.initVolMult * volBps));
      } else if (peakGainBps < 1600) {
        trailBps = Math.min(CFG.rideMaxStopBps, Math.max(CFG.rideMinStopBps, CFG.rideVolMult * volBps));
      } else {
        trailBps = Math.min(CFG.paraMaxStopBps, Math.max(CFG.paraMinStopBps, CFG.paraVolMult * volBps));
      }

      const dropFromPeakBps = st.peakEntry > 0 ? ((st.peakEntry - cNum) / st.peakEntry) * 10_000 : 0;
      const trendBroken = st.emaFast < st.emaSlow && momBps < CFG.exitMomBps;

      let rotateOut = false;
      if (momBps < 25 && peakGainBps < 300) {
        const myRatio = momBps / volBps;
        for (const other of UNIVERSE) {
          const ost = this.states.get(other);
          if (other !== cd.asset && ost !== undefined && ost.cooldown === 0) {
            const osig = this.evalSignal(other);
            if (osig.ok && osig.momBps > momBps + 150 && osig.score > Math.max(CFG.rotMinScore, myRatio + 2.5)) {
              rotateOut = true;
            }
          }
        }
      }

      if (dropFromPeakBps >= trailBps || trendBroken || ddBps >= CFG.ddBrakeBps || rotateOut) {
        this.pending.push({ asset: cd.asset, side: 'sell', amount: heldQty, t: cd.t });
        return { action: 'sell', pct: 100 };
      }
      return HOLD;
    }

    // 2. Minimum 1-trade guarantee near end of 288-step window
    if (this.stepIdx === CFG.fallbackStep && cd.asset === 'ETH' && this.trades === 0 && this.pending.length === 0) {
      const spend = (eq * 20n) / 100n;
      if (spend > 0n && spend <= this.btc) {
        this.pending.push({ asset: cd.asset, side: 'buy', amount: spend, t: cd.t });
        return { action: 'buy', pct: 20 };
      }
    }

    if (ddBps >= CFG.ddBrakeBps || st.cooldown > 0 || this.stepIdx >= 276) {
      return HOLD;
    }

    const activeCount =
      UNIVERSE.filter((a) => (this.qty.get(a) ?? 0n) > 0n).length +
      this.pending.filter((p) => p.side === 'buy').length;
    if (activeCount >= 1) return HOLD;

    const sig = this.evalSignal(cd.asset);
    if (!sig.ok) return HOLD;

    // Select strictly the #1 highest-scoring eligible asset
    for (const other of UNIVERSE) {
      const ost = this.states.get(other);
      if (other !== cd.asset && ost !== undefined && ost.cooldown === 0) {
        const osig = this.evalSignal(other);
        if (osig.ok && osig.score > sig.score) return HOLD;
      }
    }

    const estStopBps = Math.min(CFG.initMaxStopBps, Math.max(CFG.initMinStopBps, CFG.initVolMult * volBps));
    let effBudget: number = CFG.riskBudgetBps;
    let minP: number = CFG.minInitPct;
    let maxP: number = CFG.maxInitPct;
    if (ddBps >= 260) {
      effBudget *= 0.45;
      minP = 28;
      maxP = 45;
    } else if (ddBps >= 180) {
      effBudget *= 0.65;
      minP = 40;
      maxP = 65;
    }
    const rawPct = Math.floor((effBudget / estStopBps) * 100);
    const pct = Math.max(minP, Math.min(maxP, rawPct));

    const spend = (eq * BigInt(pct)) / 100n;
    const waitingBuy = this.pending.filter((p) => p.side === 'buy').reduce((a, b) => a + b.amount, 0n);
    if (spend <= 0n || spend > this.btc - waitingBuy) return HOLD;

    this.pending.push({ asset: cd.asset, side: 'buy', amount: spend, t: cd.t });
    return { action: 'buy', pct };
  }

  decideLine(line: string): { action: 'hold' } | { action: 'buy' | 'sell'; pct: number } {
    const parsed = parseCandleLine(line);
    if (parsed === null) return HOLD;
    return this.decideCandle(parsed);
  }
}

export function parseCandleLine(line: string): CandleInput | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const { asset, t, open, high, low, close } = obj;
  if (typeof asset !== 'string' || !Number.isSafeInteger(t)) return null;
  for (const px of [open, high, low, close]) {
    if (typeof px !== 'string' || !/^[0-9]{1,20}$/.test(px)) return null;
  }
  return {
    asset,
    t: t as number,
    o: BigInt(open as string),
    h: BigInt(high as string),
    l: BigInt(low as string),
    c: BigInt(close as string),
  };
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

export async function runMain(): Promise<void> {
  const bot = new TradingBot();
  for await (const line of stdinLines()) {
    const decision = bot.decideLine(line);
    if (!process.stdout.write(`${JSON.stringify(decision)}\n`)) {
      await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
    }
  }
}

const isEntry =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1] !== undefined &&
  /(?:^|[\\/])main\.(?:ts|js)$/.test(process.argv[1]);

if (isEntry) {
  await runMain();
}
