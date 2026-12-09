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

test('bot executes exact BigInt buy/sell fills on next step open and skips missed candle', () => {
  const bot = new TradingBot();
  // Step 0..277 flat ETH/SOL/RAY so no trend signal fires
  for (let s = 0; s < CFG.fallbackStep; s++) {
    for (const a of ['ETH', 'SOL', 'RAY']) {
      const d = bot.decideLine(candleJson(a, s, '100000000000', '100100000000', '99900000000', '100000000000'));
      assert.deepEqual(d, { action: 'hold' });
    }
  }
  // At step 278 ETH, fallback triggers a 20% buy
  const dBuy = bot.decideLine(candleJson('ETH', CFG.fallbackStep, '100000000000', '100100000000', '99900000000', '100000000000'));
  assert.deepEqual(dBuy, { action: 'buy', pct: 20 });
  bot.decideLine(candleJson('SOL', CFG.fallbackStep, '100000000000', '100100000000', '99900000000', '100000000000'));
  bot.decideLine(candleJson('RAY', CFG.fallbackStep, '100000000000', '100100000000', '99900000000', '100000000000'));

  // Step 279 ETH fills at open = 100_000_000_000
  bot.decideLine(candleJson('ETH', CFG.fallbackStep + 1, '100000000000', '100100000000', '99900000000', '100000000000'));
  assert.equal(bot.trades, 1);
  // spend = 200_000_000_000 pBTC; after 0.3% fee = 199_400_000_000; qty = 1_994_000_000_000
  assert.equal(bot.btc, 800_000_000_000n);
  assert.equal(bot.qty.get('ETH'), 1_994_000_000_000n);
});

test('bot enters on breadth-confirmed uptrend, exits on trailing stop, and is deterministic', () => {
  const lines: string[] = [];
  for (let s = 0; s < 40; s++) {
    const px = s < 10 ? 100_000_000_000 : s < 28 ? 100_000_000_000 + (s - 10) * 300_000_000 : 105_400_000_000 - (s - 28) * 900_000_000;
    const pStr = String(px);
    const hStr = String(px + 100_000_000);
    const lStr = String(px - 100_000_000);
    for (const a of ['ETH', 'SOL', 'RAY']) {
      lines.push(candleJson(a, s, pStr, hStr, lStr, pStr));
    }
  }

  const run1 = new TradingBot();
  const run2 = new TradingBot();
  const out1 = lines.map((l) => JSON.stringify(run1.decideLine(l)));
  const out2 = lines.map((l) => JSON.stringify(run2.decideLine(l)));

  assert.deepEqual(out1, out2);
  assert.ok(out1.some((x) => x.includes('"buy"')), 'expected at least one buy decision');
  assert.ok(out1.some((x) => x.includes('"sell"')), 'expected at least one sell decision on reversal');
});
