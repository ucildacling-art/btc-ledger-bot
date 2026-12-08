import * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import * as crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

const SCALE = 1_000_000_000_000n;
const FEE_NUM = 9970n;
const FEE_DEN = 10000n;
const UNIVERSE = ['ETH', 'SOL', 'RAY'];

export function parseArgs(argv) {
  let kitDir = '/home/hatch/workspace/makefun/btc-ledger/kit';
  let botPath = path.resolve(process.cwd(), 'main.ts');
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--kit' && argv[i + 1]) {
      kitDir = path.resolve(argv[++i]);
    } else if (argv[i] === '--bot' && argv[i + 1]) {
      botPath = path.resolve(argv[++i]);
    }
  }
  return { kitDir, botPath };
}

function loadCandles(kitDir, series) {
  const gzPath = path.join(kitDir, 'dataset', 'candles', `${series}.ndjson.gz`);
  const txt = zlib.gunzipSync(fs.readFileSync(gzPath)).toString('utf8').trim();
  return txt.split('\n').map((l) => JSON.parse(l));
}

export function buildPracticeSteps(kitDir) {
  const btcMap = new Map(loadCandles(kitDir, 'BTC').map((c) => [c.t, c]));
  const maps = Object.fromEntries(
    UNIVERSE.map((a) => [a, new Map(loadCandles(kitDir, a).map((c) => [c.t, c]))])
  );
  const timestamps = [...btcMap.keys()].sort((a, b) => a - b);

  return timestamps.map((t) => {
    const b = btcMap.get(t);
    const step = [];
    for (const asset of UNIVERSE) {
      const r = maps[asset].get(t);
      if (!r) continue;
      const o = (BigInt(r.o) * SCALE) / BigInt(b.o);
      const c = (BigInt(r.c) * SCALE) / BigInt(b.c);
      let h = (BigInt(r.h) * SCALE) / BigInt(b.l);
      let l = (BigInt(r.l) * SCALE) / BigInt(b.h);
      if (o > h) h = o;
      if (c > h) h = c;
      if (o < l) l = o;
      if (c < l) l = c;
      step.push({ asset, t, open: o, high: h, low: l, close: c });
    }
    return step;
  });
}

export function reverseSteps(steps) {
  const n = steps.length;
  return steps.map((_, idx) => {
    const src = steps[n - 1 - idx];
    const t = steps[idx][0].t;
    return src.map((cd) => ({
      asset: cd.asset,
      t,
      open: cd.close,
      high: cd.high,
      low: cd.low,
      close: cd.open,
    }));
  });
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffleReturnBlocks(steps, blockSize = 4, seed = 1) {
  const rng = mulberry32(seed);
  const stepRatios = [];
  for (let i = 0; i < steps.length; i++) {
    const m = {};
    for (const cd of steps[i]) {
      const prevC =
        i === 0 ? cd.open : steps[i - 1].find((x) => x.asset === cd.asset).close;
      m[cd.asset] = {
        ro: Number(cd.open) / Number(prevC),
        rh: Number(cd.high) / Number(prevC),
        rl: Number(cd.low) / Number(prevC),
        rc: Number(cd.close) / Number(prevC),
      };
    }
    stepRatios.push(m);
  }
  const blocks = [];
  for (let i = 0; i < stepRatios.length; i += blockSize) {
    blocks.push(stepRatios.slice(i, i + blockSize));
  }
  for (let i = blocks.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [blocks[i], blocks[j]] = [blocks[j], blocks[i]];
  }
  const flat = blocks.flat();
  const cur = Object.fromEntries(steps[0].map((cd) => [cd.asset, Number(cd.open)]));
  return flat.map((m, idx) => {
    const t = steps[idx][0].t;
    return UNIVERSE.map((asset) => {
      const base = cur[asset];
      const open = BigInt(Math.max(1, Math.round(base * m[asset].ro)));
      const close = BigInt(Math.max(1, Math.round(base * m[asset].rc)));
      let high = BigInt(Math.max(1, Math.round(base * m[asset].rh)));
      let low = BigInt(Math.max(1, Math.round(base * m[asset].rl)));
      if (open > high) high = open;
      if (close > high) high = close;
      if (open < low) low = open;
      if (close < low) low = close;
      cur[asset] = Number(close);
      return { asset, t, open, high, low, close };
    });
  });
}

export function shuffleRawBlocks(steps, blockSize = 4, seed = 1) {
  const rng = mulberry32(seed);
  const blocks = [];
  for (let i = 0; i < steps.length; i += blockSize) {
    blocks.push(steps.slice(i, i + blockSize));
  }
  for (let i = blocks.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [blocks[i], blocks[j]] = [blocks[j], blocks[i]];
  }
  return blocks.flat().map((st, idx) => {
    const t = steps[idx][0].t;
    return st.map((cd) => ({ ...cd, t }));
  });
}

function stepsToNdjson(steps) {
  const lines = [];
  for (const st of steps) {
    for (const cd of st) {
      lines.push(
        JSON.stringify({
          asset: cd.asset,
          t: cd.t,
          open: cd.open.toString(),
          high: cd.high.toString(),
          low: cd.low.toString(),
          close: cd.close.toString(),
          volume: '0',
        })
      );
    }
  }
  return `${lines.join('\n')}\n`;
}

export function runBotSubprocess(botPath, steps) {
  const input = stepsToNdjson(steps);
  const stdout = execFileSync(process.execPath, [botPath], {
    input,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  const lines = stdout.trimEnd().split('\n');
  const decisions = [];
  for (const l of lines) {
    try {
      decisions.push(JSON.parse(l));
    } catch {
      decisions.push({ action: 'hold' });
    }
  }
  return { stdout, decisions };
}

export function simulateLedger(steps, decisionProvider) {
  let btc = SCALE;
  const qty = { ETH: 0n, SOL: 0n, RAY: 0n };
  const lastC = { ETH: 0n, SOL: 0n, RAY: 0n };
  let pending = [];
  let trades = 0;
  const curve = [SCALE];
  const value = (q, p) => (q * p) / SCALE;
  const equity = () =>
    btc + value(qty.ETH, lastC.ETH) + value(qty.SOL, lastC.SOL) + value(qty.RAY, lastC.RAY);

  let lineIdx = 0;
  for (let k = 0; k < steps.length; k++) {
    const st = steps[k];
    const opens = Object.fromEntries(st.map((cd) => [cd.asset, cd.open]));
    for (const p of pending) {
      const open = opens[p.asset];
      if (!open) continue;
      if (p.side === 'buy') {
        const q = (((p.amount * FEE_NUM) / FEE_DEN) * SCALE) / open;
        if (q === 0n) continue;
        btc -= p.amount;
        qty[p.asset] += q;
        trades++;
      } else {
        const gross = value(p.amount, open);
        btc += (gross * FEE_NUM) / FEE_DEN;
        qty[p.asset] -= p.amount;
        trades++;
      }
    }
    pending = [];
    const isLast = k === steps.length - 1;
    for (const cd of st) {
      lastC[cd.asset] = cd.close;
      const d = decisionProvider(k, cd, lineIdx++);
      if (!d || d.action === 'hold' || isLast) continue;
      if (typeof d.pct !== 'number' || !Number.isInteger(d.pct) || d.pct < 20 || d.pct > 100) {
        continue;
      }
      const want = (equity() * BigInt(d.pct)) / 100n;
      if (d.action === 'buy') {
        const waiting = pending
          .filter((x) => x.side === 'buy')
          .reduce((s, x) => s + x.amount, 0n);
        if (want > btc - waiting) continue;
        pending.push({ asset: cd.asset, side: 'buy', amount: want });
      } else if (d.action === 'sell') {
        const selling = pending
          .filter((x) => x.side === 'sell' && x.asset === cd.asset)
          .reduce((s, x) => s + x.amount, 0n);
        const left = qty[cd.asset] - selling;
        if (left <= 0n) continue;
        const q = (want * SCALE) / cd.close;
        if (q === 0n) continue;
        pending.push({ asset: cd.asset, side: 'sell', amount: q >= left ? left : q });
      }
    }
    curve.push(equity());
  }

  for (const asset of UNIVERSE) {
    if (qty[asset] > 0n) {
      const gross = value(qty[asset], lastC[asset]);
      btc += (gross * FEE_NUM) / FEE_DEN;
      qty[asset] = 0n;
    }
  }
  curve.push(btc);

  let peak = curve[0];
  let num = 1n;
  let den = 1n;
  for (const e of curve) {
    if (e > peak) peak = e;
    if (e * den < num * peak) {
      num = e;
      den = peak;
    }
  }
  const score = (btc * num) / den;
  const ddPpm = ((den - num) * 1_000_000n) / den;
  return { score, final: btc, ddPpm, trades };
}

function fmtResult(label, res) {
  const s = (Number(res.score) / 1e12).toFixed(6);
  const f = (Number(res.final) / 1e12).toFixed(6);
  const dd = (Number(res.ddPpm) / 1e4).toFixed(2);
  console.log(
    `${label.padEnd(36)} score=${s} BTC  final=${f} BTC  dd=${dd}% (${res.ddPpm} ppm)  trades=${res.trades}`
  );
}

/**
 * Mode Dev only: Hindsight Dynamic Program ceiling over 4 states (BTC, ETH, SOL, RAY)
 * assuming full rotation at next open with 0.3% per leg (0.997 multiplier per switch).
 */
function computeDevDpCeiling(steps) {
  const FEE = 0.997;
  const states = ['BTC', ...UNIVERSE];
  // dp[s] = max BTC-equivalent holdings ending step k in state s
  let dp = { BTC: 1.0, ETH: 0, SOL: 0, RAY: 0 };
  for (let k = 0; k < steps.length - 1; k++) {
    const curOpens = Object.fromEntries(steps[k].map((cd) => [cd.asset, Number(cd.open)]));
    const nextOpens = Object.fromEntries(steps[k + 1].map((cd) => [cd.asset, Number(cd.open)]));
    const curVal = {
      BTC: dp.BTC,
      ETH: dp.ETH * (nextOpens.ETH / curOpens.ETH),
      SOL: dp.SOL * (nextOpens.SOL / curOpens.SOL),
      RAY: dp.RAY * (nextOpens.RAY / curOpens.RAY),
    };
    const nextDp = { BTC: 0, ETH: 0, SOL: 0, RAY: 0 };
    for (const sTo of states) {
      let best = curVal[sTo];
      for (const sFrom of states) {
        if (sFrom === sTo) continue;
        const mult = sFrom === 'BTC' || sTo === 'BTC' ? FEE : FEE * FEE;
        const cand = curVal[sFrom] * mult;
        if (cand > best) best = cand;
      }
      nextDp[sTo] = best;
    }
    dp = nextDp;
  }
  const lastOpens = Object.fromEntries(steps[steps.length - 1].map((cd) => [cd.asset, Number(cd.open)]));
  const lastCloses = Object.fromEntries(steps[steps.length - 1].map((cd) => [cd.asset, Number(cd.close)]));
  return Math.max(
    dp.BTC,
    dp.ETH * (lastCloses.ETH / lastOpens.ETH) * FEE,
    dp.SOL * (lastCloses.SOL / lastOpens.SOL) * FEE,
    dp.RAY * (lastCloses.RAY / lastOpens.RAY) * FEE
  );
}

function makeBuyHoldDecisionProvider(mode) {
  return (stepIdx, cd) => {
    if (stepIdx !== 0) return { action: 'hold' };
    if (mode === 'eth100') {
      return cd.asset === 'ETH' ? { action: 'buy', pct: 100 } : { action: 'hold' };
    }
    return { action: 'buy', pct: 33 };
  };
}

function runSuite(label, steps, botPath) {
  const sub = runBotSubprocess(botPath, steps);
  const botRes = simulateLedger(steps, (_k, _cd, idx) => sub.decisions[idx]);
  const bhEth = simulateLedger(steps, makeBuyHoldDecisionProvider('eth100'));
  const bhEq = simulateLedger(steps, makeBuyHoldDecisionProvider('eq33'));
  return { label, botRes, bhEth, bhEq, stdout: sub.stdout };
}

function main() {
  const { kitDir, botPath } = parseArgs(process.argv);
  const orig = buildPracticeSteps(kitDir);
  const rev = reverseSteps(orig);

  console.log('=== BTC Ledger Stress Test & Baselines (Mode Dev) ===');
  const dpCeiling = computeDevDpCeiling(orig);
  console.log(`Mode Dev Hindsight DP Ceiling (info only, not used by bot): ${dpCeiling.toFixed(6)} BTC\n`);

  const origRun = runSuite('Original', orig, botPath);
  const origRun2 = runBotSubprocess(botPath, orig);
  const h1 = crypto.createHash('sha256').update(origRun.stdout).digest('hex');
  const h2 = crypto.createHash('sha256').update(origRun2.stdout).digest('hex');
  console.log(`Determinism 2x SHA-256 match: ${h1 === h2} (${h1})`);

  fmtResult('Bot (Original Practice)', origRun.botRes);
  fmtResult('Buy&Hold ETH 100% (Original)', origRun.bhEth);
  fmtResult('Buy&Hold Eq 33%x3 (Original)', origRun.bhEq);
  console.log('');

  const revRun = runSuite('Time-Reversed', rev, botPath);
  fmtResult('Bot (Time-Reversed)', revRun.botRes);
  fmtResult('Buy&Hold ETH 100% (Time-Reversed)', revRun.bhEth);
  fmtResult('Buy&Hold Eq 33%x3 (Time-Reversed)', revRun.bhEq);
  console.log('');

  const botShuf = [];
  const bhEthShuf = [];
  const bhEqShuf = [];
  for (let seed = 1; seed <= 10; seed++) {
    const shuf = shuffleReturnBlocks(orig, 4, seed);
    const sRun = runSuite(`Shuf-${seed}`, shuf, botPath);
    botShuf.push(sRun.botRes);
    bhEthShuf.push(sRun.bhEth);
    bhEqShuf.push(sRun.bhEq);
  }
  const summarize = (name, arr) => {
    const avgScore = arr.reduce((s, r) => s + Number(r.score), 0) / arr.length / 1e12;
    const minScore = Math.min(...arr.map((r) => Number(r.score))) / 1e12;
    const avgDD = arr.reduce((s, r) => s + Number(r.ddPpm), 0) / arr.length / 1e4;
    const avgTrades = arr.reduce((s, r) => s + r.trades, 0) / arr.length;
    console.log(
      `${name.padEnd(36)} avgScore=${avgScore.toFixed(6)}  minScore=${minScore.toFixed(6)}  avgDD=${avgDD.toFixed(2)}%  avgTrades=${avgTrades.toFixed(1)}`
    );
  };
  summarize('Bot (Shuf 60m Return, 10x)', botShuf);
  summarize('Buy&Hold ETH 100% (Shuf 10x)', bhEthShuf);
  summarize('Buy&Hold Eq 33%x3 (Shuf 10x)', bhEqShuf);
  console.log('');

  const shufRaw = shuffleRawBlocks(orig, 4, 1);
  const rawRun = runSuite('Shuf-Raw-1', shufRaw, botPath);
  fmtResult('Bot (Shuffled 60m Raw, seed=1)', rawRun.botRes);
  fmtResult('Buy&Hold ETH 100% (Raw, seed=1)', rawRun.bhEth);
}

main();
