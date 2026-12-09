import test from 'node:test';
import assert from 'node:assert/strict';
import { CFG, TradingBot, parseCandleLine } from './main.ts';

const STEP_MS = 15 * 60_000;
const T0 = 1_700_000_000_000 - (1_700_000_000_000 % STEP_MS);

function candleJson(asset: string, step: number, o: string, h: string, l: string, c: string): string {
  return JSON.stringify({ asset, t: T0 + step * STEP_MS, open: o, high: h, low: l, close: c, volume: '0' });
}

test('parseCandleLine accepts valid lines and rejects malformed ones', () => {
  const valid = parseCandleLine(candleJson('ETH', 0, '50000000000', '51000000000', '49000000000', '50500000000'));
  assert.ok(valid !== null);
  assert.equal(valid.asset, 'ETH');
  assert.equal(valid.c, 50_500_000_000n);

  assert.equal(parseCandleLine('not-json'), null);
  assert.equal(parseCandleLine('{}'), null);
  assert.equal(parseCandleLine(candleJson('ETH', 0, '-1', '10', '10', '10')), null);
  assert.equal(parseCandleLine(candleJson('ETH', 0, '123456789012345678901', '10', '10', '10')), null);
});

test('true BTC-quoted volatility ignores inflated cross-USD high/low spread', () => {
  const botClean = new TradingBot();
  const botWideHL = new TradingBot();

  for (let s = 0; s < 16; s++) {
    const px = String(100_000_000_000 + s * 200_000_000);
    botClean.decideLine(candleJson('ETH', s, px, px, px, px));
    // Wide high/low (+5% / -5%) with identical open & close
    const wideH = String(105_000_000_000 + s * 200_000_000);
    const wideL = String(95_000_000_000 + s * 200_000_000);
    botWideHL.decideLine(candleJson('ETH', s, px, wideH, wideL, px));
  }

  const vClean = botClean.getVolBps(botClean.states.get('ETH')!);
  const vWide = botWideHL.getVolBps(botWideHL.states.get('ETH')!);
  assert.equal(vClean, vWide);
});

test('bot executes exact BigInt buy fill on step-278 fallback and skips missed candle', () => {
  const bot = new TradingBot();
  for (let s = 0; s < CFG.fallbackStep; s++) {
    for (const a of ['ETH', 'SOL', 'RAY']) {
      const d = bot.decideLine(candleJson(a, s, '100000000000', '100100000000', '99900000000', '100000000000'));
      assert.deepEqual(d, { action: 'hold' });
    }
  }
  const dBuy = bot.decideLine(candleJson('ETH', CFG.fallbackStep, '100000000000', '100100000000', '99900000000', '100000000000'));
  assert.deepEqual(dBuy, { action: 'buy', pct: 20 });
  bot.decideLine(candleJson('SOL', CFG.fallbackStep, '100000000000', '100100000000', '99900000000', '100000000000'));
  bot.decideLine(candleJson('RAY', CFG.fallbackStep, '100000000000', '100100000000', '99900000000', '100000000000'));

  // Skip step 279 for ETH (send step 280 -> missed candle rejection, 0 fill!)
  bot.decideLine(candleJson('ETH', CFG.fallbackStep + 2, '100000000000', '100100000000', '99900000000', '100000000000'));
  assert.equal(bot.trades, 0);
  assert.equal(bot.btc, 1_000_000_000_000n);
});

test('bot enters high-conviction (>=82%) on single-leader breakout, exits on trailing stop, and is deterministic', () => {
  const lines: string[] = [];
  for (let s = 0; s < 55; s++) {
    // RAY breaks out cleanly (+0.45% per bar from step 12 to 36), then reverses sharply (-1.2% per bar)
    const rayPx =
      s < 12
        ? 100_000_000_000
        : s < 36
          ? 100_000_000_000 + (s - 12) * 450_000_000
          : 110_800_000_000 - (s - 36) * 1_200_000_000;
    const flatPx = '100000000000';
    lines.push(candleJson('ETH', s, flatPx, flatPx, flatPx, flatPx));
    lines.push(candleJson('SOL', s, flatPx, flatPx, flatPx, flatPx));
    const rStr = String(rayPx);
    lines.push(candleJson('RAY', s, rStr, rStr, rStr, rStr));
  }

  const run1 = new TradingBot();
  const run2 = new TradingBot();
  const out1 = lines.map((l) => run1.decideLine(l));
  const out2 = lines.map((l) => run2.decideLine(l));

  assert.deepEqual(out1, out2);
  const buys = out1.filter((d) => d.action === 'buy') as { action: 'buy'; pct: number }[];
  const sells = out1.filter((d) => d.action === 'sell');
  assert.ok(buys.length >= 1, 'expected high-conviction buy on solo leader breakout');
  assert.ok(buys[0].pct >= 82, `expected high-conviction pct >= 82, got ${buys[0].pct}`);
  assert.ok(sells.length >= 1, 'expected trailing-stop sell on reversal');
});

test('bot rotates out of stalling holding when another asset breaks out strongly', () => {
  const bot = new TradingBot();
  for (let s = 0; s < 48; s++) {
    // ETH trends up steps 5..24 (+0.35%/bar) then stalls flat; RAY stays flat until step 24 then rips (+0.65%/bar)
    const ethPx = s < 5 ? 100_000_000_000 : s < 24 ? 100_000_000_000 + (s - 5) * 350_000_000 : 106_650_000_000;
    const rayPx = s < 24 ? 100_000_000_000 : 100_000_000_000 + (s - 24) * 650_000_000;
    const solPx = 100_000_000_000 + s * 50_000_000;
    const eStr = String(ethPx);
    const sStr = String(solPx);
    const rStr = String(rayPx);
    bot.decideLine(candleJson('ETH', s, eStr, eStr, eStr, eStr));
    bot.decideLine(candleJson('SOL', s, sStr, sStr, sStr, sStr));
    bot.decideLine(candleJson('RAY', s, rStr, rStr, rStr, rStr));
  }
  // Should have traded ETH first, rotated out when ETH stalled & RAY ripped, and entered RAY
  assert.ok(bot.trades >= 2, `expected rotation trades >= 2, got ${bot.trades}`);
});
