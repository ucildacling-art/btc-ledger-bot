import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BtcLedgerBot,
  parseCandleLine,
  formatDecision,
  PBTC_PER_BTC,
  QTY_PER_UNIT,
  FEE_NUM,
  FEE_DEN,
  BREAKOUT_LOOKBACK_BARS,
  BASE_POSITION_PCT,
  HALF_POSITION_PCT,
  COOLDOWN_AFTER_LOSS,
  COOLDOWN_AFTER_PROFIT,
  TAKE_PROFIT_BPS,
  FALLBACK_STEP,
  FALLBACK_BACKUP_STEP,
  FALLBACK_PCT,
} from '../main.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const STEP_MS = 900_000;
const BASE_T = 1_796_084_100_000;

function makeCandle(asset, step, price, openOverride = price) {
  const o = BigInt(openOverride);
  const c = BigInt(price);
  const h = o > c ? o : c;
  const l = o < c ? o : c;
  return {
    asset,
    t: BASE_T + step * STEP_MS,
    open: o,
    high: h,
    low: l,
    close: c,
  };
}

function feedStep(bot, step, prices, opens = prices) {
  const out = {};
  for (const asset of ['ETH', 'SOL', 'RAY']) {
    if (prices[asset] !== undefined) {
      out[asset] = bot.onCandle(
        makeCandle(asset, step, prices[asset], opens[asset] ?? prices[asset])
      );
    }
  }
  return out;
}

test('parseCandleLine parses valid candle JSON and rejects malformed lines', () => {
  const valid = JSON.stringify({
    asset: 'ETH',
    t: BASE_T,
    open: '28000000000',
    high: '28100000000',
    low: '27900000000',
    close: '28050000000',
    volume: '0',
  });
  const parsed = parseCandleLine(valid);
  assert.ok(parsed);
  assert.equal(parsed.asset, 'ETH');
  assert.equal(parsed.t, BASE_T);
  assert.equal(parsed.open, 28_000_000_000n);
  assert.equal(parsed.close, 28_050_000_000n);

  assert.equal(parseCandleLine('not json'), null);
  assert.equal(parseCandleLine('{"asset":"BTC","t":1,"open":"1","high":"1","low":"1","close":"1","volume":"0"}'), null);
  assert.equal(parseCandleLine('{"asset":"ETH","t":1,"open":"0","high":"1","low":"1","close":"1","volume":"0"}'), null);
  assert.equal(parseCandleLine('{"asset":"ETH","t":-1,"open":"1","high":"1","low":"1","close":"1","volume":"0"}'), null);
});

test('formatDecision formats hold, buy, and sell decisions within RULES pct bounds', () => {
  assert.equal(formatDecision({ action: 'hold' }), '{"action":"hold"}');
  assert.equal(formatDecision({ action: 'buy', pct: 33 }), '{"action":"buy","pct":33}');
  assert.equal(formatDecision({ action: 'sell', pct: 100 }), '{"action":"sell","pct":100}');
  assert.equal(formatDecision({ action: 'buy', pct: 19 }), '{"action":"hold"}');
  assert.equal(formatDecision({ action: 'sell', pct: 101 }), '{"action":"hold"}');
  assert.equal(formatDecision({ action: 'buy', pct: 25.5 }), '{"action":"buy","pct":26}');
});

test('requires warmup and cross-asset breadth >= 2 before entering breakout buy', () => {
  const bot = new BtcLedgerBot();
  const base = { ETH: 100_000_000_000n, SOL: 10_000_000_000n, RAY: 1_000_000_000n };

  for (let s = 0; s < BREAKOUT_LOOKBACK_BARS; s++) {
    const res = feedStep(bot, s, base);
    assert.equal(res.ETH.action, 'hold');
    assert.equal(res.SOL.action, 'hold');
    assert.equal(res.RAY.action, 'hold');
  }

  // Step 96: ETH breaks out +150 bps, but SOL and RAY are flat (breadth = 1 < 2) -> must hold.
  const singleSpike = { ETH: 101_500_000_000n, SOL: 10_000_000_000n, RAY: 1_000_000_000n };
  const r96 = feedStep(bot, BREAKOUT_LOOKBACK_BARS, singleSpike);
  assert.equal(r96.ETH.action, 'hold');

  // Step 97: SOL rises +20 bps (breadth updates after ETH line) while ETH holds at 101.5B.
  feedStep(bot, BREAKOUT_LOOKBACK_BARS + 1, {
    ETH: 101_500_000_000n,
    SOL: 10_020_000_000n,
    RAY: 1_000_000_000n,
  });

  // Step 98: ETH breaks out +200 bps over prior 96-bar high with breadth = 2 already visible -> buys 33%.
  const r98 = feedStep(bot, BREAKOUT_LOOKBACK_BARS + 2, {
    ETH: 103_600_000_000n,
    SOL: 10_020_000_000n,
    RAY: 1_000_000_000n,
  });
  assert.deepEqual(r98.ETH, { action: 'buy', pct: BASE_POSITION_PCT });
  assert.equal(r98.SOL.action, 'hold');
  assert.equal(r98.RAY.action, 'hold');
});

test('tracks BigInt fills accurately and triggers stop loss, trailing stop, take profit, and cooldown', () => {
  const bot = new BtcLedgerBot();
  const base = { ETH: 100_000_000_000n, SOL: 10_000_000_000n, RAY: 1_000_000_000n };
  for (let s = 0; s < BREAKOUT_LOOKBACK_BARS; s++) {
    feedStep(bot, s, base);
  }

  // Step 95: SOL rises +10 bps so breadth >= 2 is visible when ETH arrives first on step 96
  feedStep(bot, 95, { ETH: 100_000_000_000n, SOL: 10_010_000_000n, RAY: 1_000_000_000n });

  // Trigger ETH buy at step 96
  const r96 = feedStep(bot, 96, {
    ETH: 101_500_000_000n,
    SOL: 10_010_000_000n,
    RAY: 1_000_000_000n,
  });
  assert.deepEqual(r96.ETH, { action: 'buy', pct: BASE_POSITION_PCT });

  // Step 97 fills ETH buy at open = 101_500_000_000n
  const fillOpen = 101_500_000_000n;
  const want = (PBTC_PER_BTC * BigInt(BASE_POSITION_PCT)) / 100n;
  const expectedQty = (((want * FEE_NUM) / FEE_DEN) * QTY_PER_UNIT) / fillOpen;
  feedStep(bot, 97, { ETH: fillOpen, SOL: 10_010_000_000n, RAY: 1_000_000_000n });
  assert.equal(bot.qty.ETH, expectedQty);
  assert.equal(bot.btc, PBTC_PER_BTC - want);
  assert.equal(bot.filledTrades, 1);

  // Price rises +200 bps (arms trailing stop >= +180 bps), then pulls back -120 bps from peak -> triggers trailing sell
  const peakEth = (fillOpen * 10200n) / 10000n;
  const r98 = feedStep(bot, 98, { ETH: peakEth, SOL: 10_010_000_000n, RAY: 1_000_000_000n });
  assert.equal(r98.ETH.action, 'hold');

  const pullbackEth = (peakEth * 9880n) / 10000n;
  const r99 = feedStep(bot, 99, { ETH: pullbackEth, SOL: 10_010_000_000n, RAY: 1_000_000_000n });
  assert.deepEqual(r99.ETH, { action: 'sell', pct: 100 });

  // Step 100 fills sell -> position closed, filledTrades = 2
  feedStep(bot, 100, { ETH: pullbackEth, SOL: 10_010_000_000n, RAY: 1_000_000_000n });
  assert.equal(bot.qty.ETH, 0n);
  assert.equal(bot.filledTrades, 2);

  // Cooldown blocks immediate re-entry on ETH even on another strong breakout
  const r101 = feedStep(bot, 101, {
    ETH: 110_000_000_000n,
    SOL: 10_500_000_000n,
    RAY: 1_000_000_000n,
  });
  assert.equal(r101.ETH.action, 'hold');
});

test('layered drawdown brakes enforce half size at 3%, no buy at 6%, and permanent liquidation at 12%', () => {
  const bot = new BtcLedgerBot();
  const base = { ETH: 100_000_000_000n, SOL: 10_000_000_000n, RAY: 1_000_000_000n };
  for (let s = 0; s < BREAKOUT_LOOKBACK_BARS; s++) {
    feedStep(bot, s, base);
  }

  // Buy ETH at step 96
  feedStep(bot, 96, { ETH: 101_500_000_000n, SOL: 10_010_000_000n, RAY: 1_000_000_000n });
  // Fill at step 97
  feedStep(bot, 97, { ETH: 101_500_000_000n, SOL: 10_010_000_000n, RAY: 1_000_000_000n });

  // Simulate portfolio drawdown of ~350 bps (3.5%) via ETH drop below -160 bps stop loss
  // Also test direct half-size selection when portfolio DD >= 300 bps
  bot.peakEquity = PBTC_PER_BTC;
  bot.btc = (PBTC_PER_BTC * 9650n) / 10000n;
  bot.qty.ETH = 0n;
  bot.lastTradeStep.ETH = -999;

  // Trigger a fresh breakout on ETH while portfolio is in 3.5% DD -> should size at HALF_POSITION_PCT (20)
  const r105 = feedStep(bot, 105, {
    ETH: 105_000_000_000n,
    SOL: 10_100_000_000n,
    RAY: 1_000_000_000n,
  });
  assert.deepEqual(r105.ETH, { action: 'buy', pct: HALF_POSITION_PCT });

  // Clear pending and test 6% DD blocks new buys
  const bot6 = new BtcLedgerBot();
  for (let s = 0; s < BREAKOUT_LOOKBACK_BARS; s++) feedStep(bot6, s, base);
  bot6.peakEquity = PBTC_PER_BTC;
  bot6.btc = (PBTC_PER_BTC * 9350n) / 10000n;
  const rBlocked = feedStep(bot6, 96, {
    ETH: 102_000_000_000n,
    SOL: 10_200_000_000n,
    RAY: 1_000_000_000n,
  });
  assert.equal(rBlocked.ETH.action, 'hold');

  // Test 12% DD triggers permanent brake and liquidates held SOL
  const bot12 = new BtcLedgerBot();
  feedStep(bot12, 0, base);
  bot12.peakEquity = PBTC_PER_BTC;
  bot12.btc = 500_000_000_000n;
  bot12.qty.SOL = 30n * QTY_PER_UNIT; // worth 300B pBTC -> equity 800B -> 20% DD
  bot12.entryPrice.SOL = 10_000_000_000;
  bot12.peakPrice.SOL = 10_000_000_000;
  const r12 = feedStep(bot12, 1, base);
  assert.deepEqual(r12.SOL, { action: 'sell', pct: 100 });
  assert.equal(bot12.permanentBrake, true);
});

test('fallback probe buys 20% ETH at step 285 when zero filled trades occurred', () => {
  const bot = new BtcLedgerBot();
  const flat = { ETH: 100_000_000_000n, SOL: 10_000_000_000n, RAY: 1_000_000_000n };
  for (let s = 0; s < FALLBACK_STEP; s++) {
    const r = feedStep(bot, s, flat);
    assert.equal(r.ETH.action, 'hold');
  }
  const r285 = feedStep(bot, FALLBACK_STEP, flat);
  assert.deepEqual(r285.ETH, { action: 'buy', pct: FALLBACK_PCT });
  assert.equal(r285.SOL.action, 'hold');
  assert.equal(r285.RAY.action, 'hold');
});

test('step-286 backup fallback fires on SOL when ETH candle is missing at step 285', () => {
  const bot = new BtcLedgerBot();
  const flat = { ETH: 100_000_000_000n, SOL: 10_000_000_000n, RAY: 1_000_000_000n };
  for (let s = 0; s < FALLBACK_STEP; s++) {
    feedStep(bot, s, flat);
  }
  // ETH missing at step 285
  const r285 = feedStep(bot, FALLBACK_STEP, { SOL: 10_000_000_000n, RAY: 1_000_000_000n });
  assert.equal(r285.SOL.action, 'hold');
  assert.equal(r285.RAY.action, 'hold');

  // ETH still missing at step 286 -> SOL triggers backup fallback buy 20%
  const r286 = feedStep(bot, FALLBACK_BACKUP_STEP, { SOL: 10_000_000_000n, RAY: 1_000_000_000n });
  assert.deepEqual(r286.SOL, { action: 'buy', pct: FALLBACK_PCT });
  assert.equal(r286.RAY.action, 'hold');
});

test('drops unmatched pending order when asset has no candle at next step, freeing reserved BTC', () => {
  const bot = new BtcLedgerBot();
  const base = { ETH: 100_000_000_000n, SOL: 10_000_000_000n, RAY: 1_000_000_000n };
  for (let s = 0; s < FALLBACK_STEP; s++) {
    feedStep(bot, s, base);
  }
  // Queue ETH fallback buy at step 285
  const r285 = feedStep(bot, FALLBACK_STEP, base);
  assert.deepEqual(r285.ETH, { action: 'buy', pct: FALLBACK_PCT });
  assert.equal(bot.pending.length, 1);

  // Step 286 arrives without ETH candle -> at step 287 ETH order must be expired and BTC unreserved
  feedStep(bot, FALLBACK_BACKUP_STEP, { SOL: 10_000_000_000n, RAY: 1_000_000_000n });
  feedStep(bot, FALLBACK_BACKUP_STEP + 1, { ETH: 100_000_000_000n, SOL: 10_000_000_000n, RAY: 1_000_000_000n });
  assert.equal(bot.btc, PBTC_PER_BTC);
  assert.equal(bot.qty.ETH, 0n);
});

test('rate limits enforce at most 1 buy and 1 sell per step across assets', () => {
  const bot = new BtcLedgerBot();
  const base = { ETH: 100_000_000_000n, SOL: 10_000_000_000n, RAY: 1_000_000_000n };
  for (let s = 0; s < BREAKOUT_LOOKBACK_BARS; s++) {
    feedStep(bot, s, base);
  }
  feedStep(bot, 96, { ETH: 100_000_000_000n, SOL: 10_010_000_000n, RAY: 1_001_000_000n });

  // Both ETH and SOL qualify for breakout on step 97 -> only ETH (first in step) may buy
  const r97 = feedStep(bot, 97, {
    ETH: 102_000_000_000n,
    SOL: 10_200_000_000n,
    RAY: 1_002_000_000n,
  });
  assert.deepEqual(r97.ETH, { action: 'buy', pct: BASE_POSITION_PCT });
  assert.equal(r97.SOL.action, 'hold');

  // Force two open positions hitting stop-loss at once (clear pending buy first) -> only 1 sell per step
  bot.pending = [];
  bot.qty.ETH = 1n * QTY_PER_UNIT;
  bot.entryPrice.ETH = 100_000_000_000;
  bot.peakPrice.ETH = 100_000_000_000;
  bot.qty.SOL = 10n * QTY_PER_UNIT;
  bot.entryPrice.SOL = 10_000_000_000;
  bot.peakPrice.SOL = 10_000_000_000;
  const r98 = feedStep(bot, 98, {
    ETH: 97_000_000_000n,
    SOL: 9_700_000_000n,
    RAY: 1_002_000_000n,
  });
  assert.deepEqual(r98.ETH, { action: 'sell', pct: 100 });
  assert.equal(r98.SOL.action, 'hold');
});

test('subprocess stdio run is deterministic across two independent executions', () => {
  const lines = [];
  for (let s = 0; s < 105; s++) {
    const t = BASE_T + s * STEP_MS;
    const eth = s < 96 ? '100000000000' : String(100_000_000_000 + (s - 95) * 400_000_000);
    const sol = s < 95 ? '10000000000' : String(10_000_000_000 + (s - 94) * 50_000_000);
    const ray = '1000000000';
    lines.push(JSON.stringify({ asset: 'ETH', t, open: eth, high: eth, low: eth, close: eth, volume: '0' }));
    lines.push(JSON.stringify({ asset: 'SOL', t, open: sol, high: sol, low: sol, close: sol, volume: '0' }));
    lines.push(JSON.stringify({ asset: 'RAY', t, open: ray, high: ray, low: ray, close: ray, volume: '0' }));
  }
  const input = `${lines.join('\n')}\n`;
  const mainPath = path.join(REPO_ROOT, 'main.ts');
  const out1 = execFileSync(process.execPath, [mainPath], { input, encoding: 'utf8' });
  const out2 = execFileSync(process.execPath, [mainPath], { input, encoding: 'utf8' });
  assert.equal(out1, out2);
  const outLines = out1.trim().split('\n');
  assert.equal(outLines.length, lines.length);
  assert.ok(outLines.some((l) => l.includes('"action":"buy"')));
});

test('differentiates cooldown after profit exit vs stop-loss exit', () => {
  assert.equal(COOLDOWN_AFTER_PROFIT, 24);
  assert.equal(COOLDOWN_AFTER_LOSS, 48);

  const bot = new BtcLedgerBot();
  const base = { ETH: 100_000_000_000n, SOL: 10_000_000_000n, RAY: 1_000_000_000n };
  for (let s = 0; s < BREAKOUT_LOOKBACK_BARS; s++) {
    feedStep(bot, s, base);
  }

  // Breadth setup at step 96, then ETH breakout buy at step 97
  feedStep(bot, 96, { ETH: 100_000_000_000n, SOL: 10_010_000_000n, RAY: 1_000_000_000n });
  const r97 = feedStep(bot, 97, { ETH: 101_500_000_000n, SOL: 10_010_000_000n, RAY: 1_000_000_000n });
  assert.deepEqual(r97.ETH, { action: 'buy', pct: BASE_POSITION_PCT });

  // Fill ETH buy at step 98, then trigger TP (+620 bps) at step 99 and fill sell at step 100
  const ethFill = 101_500_000_000n;
  feedStep(bot, 98, { ETH: ethFill, SOL: 10_010_000_000n, RAY: 1_000_000_000n });
  const ethTp = (ethFill * 10620n) / 10000n;
  const r99 = feedStep(bot, 99, { ETH: ethTp, SOL: 10_010_000_000n, RAY: 1_000_000_000n });
  assert.deepEqual(r99.ETH, { action: 'sell', pct: 100 });
  feedStep(bot, 100, { ETH: ethTp, SOL: 10_010_000_000n, RAY: 1_000_000_000n });
  assert.equal(bot.qty.ETH, 0n);

  // Also test SL cooldown on SOL: buy at step 101, fill at 102, hit SL (-200 bps) at 103, fill sell at 104
  const r101 = feedStep(bot, 101, { ETH: ethTp, SOL: 10_200_000_000n, RAY: 1_005_000_000n });
  assert.deepEqual(r101.SOL, { action: 'buy', pct: BASE_POSITION_PCT });
  const solFill = 10_200_000_000n;
  feedStep(bot, 102, { ETH: ethTp, SOL: solFill, RAY: 1_005_000_000n });
  const solSl = (solFill * 9800n) / 10000n;
  const r103 = feedStep(bot, 103, { ETH: ethTp, SOL: solSl, RAY: 1_005_000_000n });
  assert.deepEqual(r103.SOL, { action: 'sell', pct: 100 });
  feedStep(bot, 104, { ETH: ethTp, SOL: solSl, RAY: 1_005_000_000n });
  assert.equal(bot.qty.SOL, 0n);

  // Advance flat through step 111 (ETH profit sell was step 100 -> +12 bars at step 112 < 24)
  for (let s = 105; s <= 111; s++) {
    feedStep(bot, s, { ETH: ethTp, SOL: solSl, RAY: 1_005_000_000n });
  }
  const r112 = feedStep(bot, 112, {
    ETH: (ethTp * 10200n) / 10000n,
    SOL: solSl,
    RAY: 1_020_000_000n,
  });
  assert.equal(r112.ETH.action, 'hold');

  // At step 124 (24 bars after ETH profit sell fill at 100), ETH re-entry on fresh breakout is allowed
  // Bump SOL at step 123 so breadth >= 2 is visible when ETH candle arrives first on step 124
  const ethHigh = (ethTp * 10200n) / 10000n;
  for (let s = 113; s <= 122; s++) {
    feedStep(bot, s, { ETH: ethHigh, SOL: solSl, RAY: 1_020_000_000n });
  }
  feedStep(bot, 123, { ETH: ethHigh, SOL: (solSl * 10020n) / 10000n, RAY: 1_020_000_000n });
  const r124 = feedStep(bot, 124, {
    ETH: (ethHigh * 10200n) / 10000n,
    SOL: (solSl * 10020n) / 10000n,
    RAY: 1_020_000_000n,
  });
  assert.deepEqual(r124.ETH, { action: 'buy', pct: BASE_POSITION_PCT });

  // Advance to step 128 (24 bars after SOL loss sell fill at 104): SOL must STILL be blocked (< 48)
  const eth2 = (ethHigh * 10200n) / 10000n;
  for (let s = 125; s <= 127; s++) {
    feedStep(bot, s, { ETH: eth2, SOL: 10_200_000_000n, RAY: 1_020_000_000n });
  }
  const r128 = feedStep(bot, 128, {
    ETH: eth2,
    SOL: 10_500_000_000n,
    RAY: 1_040_000_000n,
  });
  assert.equal(r128.SOL.action, 'hold');

  // At step 152 (48 bars after SOL loss sell fill at 104), SOL re-entry is allowed
  for (let s = 129; s <= 151; s++) {
    feedStep(bot, s, { ETH: eth2, SOL: 10_500_000_000n, RAY: 1_040_000_000n });
  }
  const r152 = feedStep(bot, 152, {
    ETH: (eth2 * 10050n) / 10000n,
    SOL: 10_800_000_000n,
    RAY: 1_040_000_000n,
  });
  assert.deepEqual(r152.SOL, { action: 'buy', pct: BASE_POSITION_PCT });
});

test('raised TAKE_PROFIT_BPS lets a +500 bps winner continue holding until +600 bps', () => {
  assert.equal(TAKE_PROFIT_BPS, 600);
  const bot = new BtcLedgerBot();
  const base = { ETH: 100_000_000_000n, SOL: 10_000_000_000n, RAY: 1_000_000_000n };
  for (let s = 0; s < BREAKOUT_LOOKBACK_BARS; s++) {
    feedStep(bot, s, base);
  }
  feedStep(bot, 96, { ETH: 100_000_000_000n, SOL: 10_010_000_000n, RAY: 1_000_000_000n });
  const r97 = feedStep(bot, 97, { ETH: 101_500_000_000n, SOL: 10_010_000_000n, RAY: 1_000_000_000n });
  assert.deepEqual(r97.ETH, { action: 'buy', pct: BASE_POSITION_PCT });

  const fillOpen = 101_500_000_000n;
  feedStep(bot, 98, { ETH: fillOpen, SOL: 10_010_000_000n, RAY: 1_000_000_000n });

  // +500 bps would have exited under old 450 bps TP, but now must hold
  const plus500 = (fillOpen * 10500n) / 10000n;
  const r99 = feedStep(bot, 99, { ETH: plus500, SOL: 10_010_000_000n, RAY: 1_000_000_000n });
  assert.equal(r99.ETH.action, 'hold');

  // +610 bps clears TAKE_PROFIT_BPS = 600 -> triggers sell pct: 100
  const plus610 = (fillOpen * 10610n) / 10000n;
  const r100 = feedStep(bot, 100, { ETH: plus610, SOL: 10_010_000_000n, RAY: 1_000_000_000n });
  assert.deepEqual(r100.ETH, { action: 'sell', pct: 100 });
});

test('trailing stop exits on pullback from +500 bps peak and applies profit cooldown', () => {
  const bot = new BtcLedgerBot();
  const base = { ETH: 100_000_000_000n, SOL: 10_000_000_000n, RAY: 1_000_000_000n };
  for (let s = 0; s < BREAKOUT_LOOKBACK_BARS; s++) {
    feedStep(bot, s, base);
  }
  feedStep(bot, 96, { ETH: 100_000_000_000n, SOL: 10_010_000_000n, RAY: 1_000_000_000n });
  const r97 = feedStep(bot, 97, { ETH: 101_500_000_000n, SOL: 10_010_000_000n, RAY: 1_000_000_000n });
  assert.deepEqual(r97.ETH, { action: 'buy', pct: BASE_POSITION_PCT });

  const fillOpen = 101_500_000_000n;
  feedStep(bot, 98, { ETH: fillOpen, SOL: 10_010_000_000n, RAY: 1_000_000_000n });

  const peak500 = (fillOpen * 10500n) / 10000n;
  assert.equal(feedStep(bot, 99, { ETH: peak500, SOL: 10_010_000_000n, RAY: 1_000_000_000n }).ETH.action, 'hold');

  // Pull back -120 bps from +500 bps peak -> trailing stop triggers sell pct: 100
  const pullback = (peak500 * 9880n) / 10000n;
  const r100 = feedStep(bot, 100, { ETH: pullback, SOL: 10_010_000_000n, RAY: 1_000_000_000n });
  assert.deepEqual(r100.ETH, { action: 'sell', pct: 100 });

  // Fill sell at step 101 -> cooldownBars.ETH becomes COOLDOWN_AFTER_PROFIT (24)
  feedStep(bot, 101, { ETH: pullback, SOL: 10_010_000_000n, RAY: 1_000_000_000n });
  assert.equal(bot.qty.ETH, 0n);
  assert.equal(bot.cooldownBars.ETH, COOLDOWN_AFTER_PROFIT);
});

test('gap-down hitting both trailing pullback and stop loss enforces COOLDOWN_AFTER_LOSS', () => {
  const bot = new BtcLedgerBot();
  const base = { ETH: 100_000_000_000n, SOL: 10_000_000_000n, RAY: 1_000_000_000n };
  for (let s = 0; s < BREAKOUT_LOOKBACK_BARS; s++) {
    feedStep(bot, s, base);
  }
  feedStep(bot, 96, { ETH: 100_000_000_000n, SOL: 10_010_000_000n, RAY: 1_000_000_000n });
  feedStep(bot, 97, { ETH: 101_500_000_000n, SOL: 10_010_000_000n, RAY: 1_000_000_000n });
  const fillOpen = 101_500_000_000n;
  feedStep(bot, 98, { ETH: fillOpen, SOL: 10_010_000_000n, RAY: 1_000_000_000n });

  // Arm trailing at +200 bps
  const armed = (fillOpen * 10200n) / 10000n;
  feedStep(bot, 99, { ETH: armed, SOL: 10_010_000_000n, RAY: 1_000_000_000n });

  // Sudden gap-down to -200 bps breaches both trailing and SL -> must classify as loss
  const gapDown = (fillOpen * 9800n) / 10000n;
  const r100 = feedStep(bot, 100, { ETH: gapDown, SOL: 10_010_000_000n, RAY: 1_000_000_000n });
  assert.deepEqual(r100.ETH, { action: 'sell', pct: 100 });
  feedStep(bot, 101, { ETH: gapDown, SOL: 10_010_000_000n, RAY: 1_000_000_000n });
  assert.equal(bot.cooldownBars.ETH, COOLDOWN_AFTER_LOSS);
});

test('fallback probe at step 285 stays independent of cooldown entry gate', () => {
  const bot = new BtcLedgerBot();
  const flat = { ETH: 100_000_000_000n, SOL: 10_000_000_000n, RAY: 1_000_000_000n };
  for (let s = 0; s < FALLBACK_STEP; s++) {
    feedStep(bot, s, flat);
  }
  // Even if lastTradeStep was recent, fallback probe still fires when filledTrades === 0
  bot.lastTradeStep.ETH = FALLBACK_STEP - 1;
  bot.cooldownBars.ETH = COOLDOWN_AFTER_LOSS;
  const r285 = feedStep(bot, FALLBACK_STEP, flat);
  assert.deepEqual(r285.ETH, { action: 'buy', pct: FALLBACK_PCT });
});
