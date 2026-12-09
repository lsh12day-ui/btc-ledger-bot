/**
 * BTC Ledger Bot: Breadth-Confirmed Breakout + Adaptive Trailing Stop.
 *
 * Protocol: agent-fun/btc-ledger/v1 (lockstep stdin/stdout, one JSON line out per candle line in).
 * Assets: ETH, SOL, RAY quoted in pBTC (10^-12 BTC). Zero dependencies, exact BigInt ledger.
 */

const STEP_MS = 15 * 60_000;
const PBTC_PER_BTC = 10n ** 12n;
const QTY_PER_UNIT = 10n ** 12n;
const BPS = 10_000n;
const FEE_KEEP_BPS = 9970n;
const UNIVERSE = ['ETH', 'SOL', 'RAY'] as const;
const HOLD = { action: 'hold' } as const;

export const CFG = {
  fastEma: 6,
  slowEma: 18,
  slopeLag: 4,
  minBreadth: 2,
  momBars: 12,
  erWindow: 12,
  minER: 0.45,
  donchianBars: 18,
  atrBars: 12,
  minEntryBps: 165,
  minStopBps: 160,
  atrMult: 3.0,
  exitMomBps: -25,
  ddBrakeBps: 350,
  cooldownBars: 8,
  positionPct: 40,
  maxPositions: 2,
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
  trBps: number[];
  emaFast: number | null;
  emaSlow: number | null;
  emaSlowHist: number[];
  peakEntry: number;
  cooldown: number;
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
        trBps: [],
        emaFast: null,
        emaSlow: null,
        emaSlowHist: [],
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

  private settlePending(cd: CandleInput): void {
    const remaining: PendingOrder[] = [];
    for (const p of this.pending) {
      if (p.asset === cd.asset) {
        if (cd.t === p.t + STEP_MS) {
          if (p.side === 'buy') {
            const afterFee = (p.amount * FEE_KEEP_BPS) / BPS;
            const boughtQty = (afterFee * QTY_PER_UNIT) / cd.o;
            if (boughtQty > 0n) {
              this.btc -= p.amount;
              this.qty.set(cd.asset, (this.qty.get(cd.asset) ?? 0n) + boughtQty);
              const st = this.states.get(cd.asset);
              if (st) st.peakEntry = Number(cd.c);
              this.trades += 1;
            }
          } else {
            const gross = (p.amount * cd.o) / QTY_PER_UNIT;
            const proceeds = (gross * FEE_KEEP_BPS) / BPS;
            this.btc += proceeds;
            this.qty.set(cd.asset, (this.qty.get(cd.asset) ?? 0n) - p.amount);
            const st = this.states.get(cd.asset);
            if (st) {
              st.peakEntry = 0;
              st.cooldown = CFG.cooldownBars;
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
      st = { closes: [], trBps: [], emaFast: null, emaSlow: null, emaSlowHist: [], peakEntry: 0, cooldown: 0 };
      this.states.set(cd.asset, st);
    }
    if (st.cooldown > 0) st.cooldown -= 1;

    const cNum = Number(cd.c);
    const hNum = Number(cd.h);
    const lNum = Number(cd.l);
    const tr =
      prevClose !== undefined
        ? Math.max(hNum - lNum, Math.abs(hNum - Number(prevClose)), Math.abs(lNum - Number(prevClose)))
        : hNum - lNum;
    const trBp = cNum > 0 ? (tr / cNum) * 10_000 : 0;

    st.closes.push(cNum);
    st.trBps.push(trBp);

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
    const momBps = n > CFG.momBars ? (cNum / st.closes[n - 1 - CFG.momBars] - 1) * 10_000 : 0;

    let er = 0;
    if (n > CFG.erWindow) {
      const netMove = Math.abs(cNum - st.closes[n - 1 - CFG.erWindow]);
      let sumMove = 0;
      for (let i = n - CFG.erWindow; i < n; i++) {
        sumMove += Math.abs(st.closes[i] - st.closes[i - 1]);
      }
      er = sumMove > 0 ? netMove / sumMove : 0;
    }

    const atrSlice = st.trBps.slice(-CFG.atrBars);
    const atrBps = atrSlice.reduce((a, b) => a + b, 0) / atrSlice.length;

    // Exit rules for an active position
    if (heldQty > 0n) {
      const trailBps = Math.max(CFG.minStopBps, CFG.atrMult * atrBps);
      const dropFromPeakBps = st.peakEntry > 0 ? ((st.peakEntry - cNum) / st.peakEntry) * 10_000 : 0;
      const trendBroken = st.emaFast < st.emaSlow && momBps < CFG.exitMomBps;
      const ddStop = ddBps >= CFG.ddBrakeBps;
      if (dropFromPeakBps >= trailBps || trendBroken || ddStop) {
        this.pending.push({ asset: cd.asset, side: 'sell', amount: heldQty, t: cd.t });
        return { action: 'sell', pct: 100 };
      }
      return HOLD;
    }

    // Guarantee at least 1 filled trade before the 288-step window ends
    if (this.stepIdx === CFG.fallbackStep && cd.asset === 'ETH' && this.trades === 0 && this.pending.length === 0) {
      const spend = (eq * 20n) / 100n;
      if (spend > 0n && spend <= this.btc) {
        this.pending.push({ asset: cd.asset, side: 'buy', amount: spend, t: cd.t });
        return { action: 'buy', pct: 20 };
      }
    }

    if (n < CFG.slowEma || st.cooldown > 0 || ddBps >= CFG.ddBrakeBps) {
      return HOLD;
    }

    const activeCount =
      UNIVERSE.filter((a) => (this.qty.get(a) ?? 0n) > 0n).length +
      this.pending.filter((p) => p.side === 'buy').length;
    if (activeCount >= CFG.maxPositions) return HOLD;

    const breadth = UNIVERSE.filter((a) => {
      const s = this.states.get(a);
      return s !== undefined && s.emaFast !== null && s.emaSlow !== null && s.emaFast > s.emaSlow;
    }).length;

    const slowSlopeOk = n > CFG.slopeLag ? st.emaSlow > st.emaSlowHist[n - 1 - CFG.slopeLag] : false;
    const prevHigh =
      n > CFG.donchianBars ? Math.max(...st.closes.slice(n - 1 - CFG.donchianBars, n - 1)) : Infinity;
    const breakout = cNum >= prevHigh;

    const trendOk =
      st.emaFast > st.emaSlow &&
      cNum > st.emaFast &&
      slowSlopeOk &&
      breadth >= CFG.minBreadth &&
      momBps >= CFG.minEntryBps &&
      er >= CFG.minER &&
      breakout;

    if (!trendOk) return HOLD;

    const spend = (eq * BigInt(CFG.positionPct)) / 100n;
    const waitingBuy = this.pending.filter((p) => p.side === 'buy').reduce((a, b) => a + b.amount, 0n);
    if (spend <= 0n || spend > this.btc - waitingBuy) return HOLD;

    this.pending.push({ asset: cd.asset, side: 'buy', amount: spend, t: cd.t });
    return { action: 'buy', pct: CFG.positionPct };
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

// Run only when executed as entrypoint (not when imported by unit tests).
const isEntry =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1] !== undefined &&
  /(?:^|[\\/])main\.(?:ts|js)$/.test(process.argv[1]);

if (isEntry) {
  await runMain();
}
