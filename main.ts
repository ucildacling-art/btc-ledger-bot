import * as readline from 'node:readline';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

export type Asset = 'ETH' | 'SOL' | 'RAY';

export interface Candle {
  asset: Asset;
  t: number;
  open: bigint;
  high: bigint;
  low: bigint;
  close: bigint;
}

export type Decision =
  | { action: 'hold' }
  | { action: 'buy'; pct: number }
  | { action: 'sell'; pct: number };

export type ExitKind = 'profit' | 'loss';

interface PendingOrder {
  asset: Asset;
  side: 'buy' | 'sell';
  amount: bigint;
  ready: boolean;
  exitKind?: ExitKind;
}

export const UNIVERSE: readonly Asset[] = ['ETH', 'SOL', 'RAY'];
export const PBTC_PER_BTC = 1_000_000_000_000n;
export const QTY_PER_UNIT = 1_000_000_000_000n;
export const FEE_NUM = 9970n;
export const FEE_DEN = 10000n;
export const STEP_MS = 900_000;

// Strategy constants: 24h Breadth-Confirmed Breakout + Trailing Stop
export const BREAKOUT_LOOKBACK_BARS = 96;
export const BREAKOUT_BUFFER_BPS = 40;
export const MOMENTUM_1H_BARS = 4;
export const MOMENTUM_1H_MIN_BPS = 100;
export const MIN_BAR_RET_BPS = 1;
export const MIN_BREADTH_ASSETS = 2;
export const COOLDOWN_AFTER_LOSS = 48;
export const COOLDOWN_AFTER_PROFIT = 24;
export const ENTRY_CUTOFF_STEP = 280;

// Layered risk management constants
export const BASE_POSITION_PCT = 33;
export const HALF_POSITION_PCT = 20;
export const HALF_SIZE_DD_BPS = 300;
export const NO_BUY_DD_BPS = 600;
export const PERMANENT_BRAKE_DD_BPS = 1200;
export const STOP_LOSS_BPS = 160;
export const TRAIL_ARM_BPS = 180;
export const TRAILING_STOP_BPS = 110;
export const TAKE_PROFIT_BPS = 600;
export const MAX_BUYS_PER_STEP = 1;
export const MAX_SELLS_PER_STEP = 1;

// Minimum-1-trade fallback constants
export const FALLBACK_STEP = 285;
export const FALLBACK_BACKUP_STEP = 286;
export const FALLBACK_PCT = 20;

const VALID_PRICE_RE = /^[1-9][0-9]{0,19}$/;

function isAsset(value: unknown): value is Asset {
  return value === 'ETH' || value === 'SOL' || value === 'RAY';
}

function parsePositiveBigInt(value: unknown): bigint | null {
  if (typeof value !== 'string' || !VALID_PRICE_RE.test(value)) {
    return null;
  }
  return BigInt(value);
}

/** Parses one NDJSON candle line from stdin; returns null on malformed input. */
export function parseCandleLine(line: string): Candle | null {
  let obj: unknown;
  try {
    obj = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof obj !== 'object' || obj === null) {
    return null;
  }
  const rec = obj as Record<string, unknown>;
  if (!isAsset(rec.asset)) {
    return null;
  }
  if (typeof rec.t !== 'number' || !Number.isSafeInteger(rec.t) || rec.t < 0) {
    return null;
  }
  const open = parsePositiveBigInt(rec.open);
  const high = parsePositiveBigInt(rec.high);
  const low = parsePositiveBigInt(rec.low);
  const close = parsePositiveBigInt(rec.close);
  if (open === null || high === null || low === null || close === null) {
    return null;
  }
  return { asset: rec.asset, t: rec.t, open, high, low, close };
}

/** Formats a decision strictly conforming to agent-fun/btc-ledger/v1. */
export function formatDecision(decision: Decision): string {
  if (decision.action === 'hold') {
    return '{"action":"hold"}';
  }
  const pct = Math.round(decision.pct);
  if (!Number.isInteger(pct) || pct < 20 || pct > 100) {
    return '{"action":"hold"}';
  }
  return JSON.stringify({ action: decision.action, pct });
}

function makeAssetRecord<T>(init: () => T): Record<Asset, T> {
  return { ETH: init(), SOL: init(), RAY: init() };
}

/** Stateful, deterministic BTC-ledger trading bot. */
export class BtcLedgerBot {
  btc: bigint = PBTC_PER_BTC;
  qty: Record<Asset, bigint> = makeAssetRecord(() => 0n);
  lastClose: Record<Asset, bigint> = makeAssetRecord(() => 0n);
  pending: PendingOrder[] = [];
  filledTrades = 0;
  peakEquity: bigint = PBTC_PER_BTC;
  permanentBrake = false;

  lastStepT = -1;
  firstT = -1;
  stepIndex = -1;
  stepBuys = 0;
  stepSells = 0;

  history: Record<Asset, number[]> = makeAssetRecord(() => []);
  entryPrice: Record<Asset, number> = makeAssetRecord(() => 0);
  peakPrice: Record<Asset, number> = makeAssetRecord(() => 0);
  lastTradeStep: Record<Asset, number> = makeAssetRecord(() => -999);
  cooldownBars: Record<Asset, number> = makeAssetRecord(() => COOLDOWN_AFTER_LOSS);

  equity(): bigint {
    let total = this.btc;
    for (const asset of UNIVERSE) {
      total += (this.qty[asset] * this.lastClose[asset]) / QTY_PER_UNIT;
    }
    return total;
  }

  private advanceStepIfNeeded(t: number): void {
    if (t === this.lastStepT) {
      return;
    }
    if (this.firstT < 0) {
      this.firstT = t;
    }
    this.lastStepT = t;
    this.stepIndex += 1;
    this.stepBuys = 0;
    this.stepSells = 0;

    // Any order already `ready` from the prior step was not filled (missing candle -> rejected
    // `no_candle` by the engine), so drop it to release reserved BTC; promote newly queued orders.
    const nextPending: PendingOrder[] = [];
    for (const order of this.pending) {
      if (!order.ready) {
        order.ready = true;
        nextPending.push(order);
      }
    }
    this.pending = nextPending;
  }

  private settlePendingForAsset(asset: Asset, open: bigint): void {
    if (open <= 0n) {
      return;
    }
    const remaining: PendingOrder[] = [];
    for (const order of this.pending) {
      if (order.ready && order.asset === asset) {
        if (order.side === 'buy') {
          const bought = (((order.amount * FEE_NUM) / FEE_DEN) * QTY_PER_UNIT) / open;
          if (bought > 0n && order.amount <= this.btc) {
            this.btc -= order.amount;
            this.qty[asset] += bought;
            this.filledTrades += 1;
            const openNum = Number(open);
            this.entryPrice[asset] = openNum;
            this.peakPrice[asset] = openNum;
            this.lastTradeStep[asset] = this.stepIndex;
            this.cooldownBars[asset] = COOLDOWN_AFTER_LOSS;
          }
        } else {
          const sellQty = order.amount > this.qty[asset] ? this.qty[asset] : order.amount;
          if (sellQty > 0n) {
            const gross = (sellQty * open) / QTY_PER_UNIT;
            const proceeds = (gross * FEE_NUM) / FEE_DEN;
            this.btc += proceeds;
            this.qty[asset] -= sellQty;
            this.filledTrades += 1;
            this.lastTradeStep[asset] = this.stepIndex;
            this.cooldownBars[asset] =
              order.exitKind === 'profit' ? COOLDOWN_AFTER_PROFIT : COOLDOWN_AFTER_LOSS;
            if (this.qty[asset] <= 0n) {
              this.qty[asset] = 0n;
              this.entryPrice[asset] = 0;
              this.peakPrice[asset] = 0;
            }
          }
        }
      } else {
        remaining.push(order);
      }
    }
    this.pending = remaining;
  }

  private reservedBuyBtc(): bigint {
    let sum = 0n;
    for (const order of this.pending) {
      if (order.side === 'buy') {
        sum += order.amount;
      }
    }
    return sum;
  }

  private tryQueueBuy(asset: Asset, pct: number, curEquity: bigint): Decision {
    if (this.stepBuys >= MAX_BUYS_PER_STEP) {
      return { action: 'hold' };
    }
    const spend = (curEquity * BigInt(pct)) / 100n;
    const available = this.btc - this.reservedBuyBtc();
    if (spend <= 0n || spend > available) {
      return { action: 'hold' };
    }
    this.pending.push({ asset, side: 'buy', amount: spend, ready: false });
    this.stepBuys += 1;
    return { action: 'buy', pct };
  }

  /**
   * Classifies a queued exit order. Loss/brake checks take precedence over hitTrail
   * so a sharp gap-down candle that breaches both trailing pullback and stop loss
   * still enforces the full COOLDOWN_AFTER_LOSS window.
   */
  private classifyExit(hitSL: boolean, hitTP: boolean, hitTrail: boolean): ExitKind {
    return !this.permanentBrake && !hitSL && (hitTP || hitTrail) ? 'profit' : 'loss';
  }

  private tryQueueSellAll(asset: Asset, exitKind: ExitKind): Decision {
    if (this.stepSells >= MAX_SELLS_PER_STEP) {
      return { action: 'hold' };
    }
    const left = this.qty[asset];
    if (left <= 0n) {
      return { action: 'hold' };
    }
    this.pending.push({ asset, side: 'sell', amount: left, ready: false, exitKind });
    this.stepSells += 1;
    return { action: 'sell', pct: 100 };
  }

  private count1hPositiveBreadth(): number {
    let positive = 0;
    for (const asset of UNIVERSE) {
      const arr = this.history[asset];
      if (arr.length > MOMENTUM_1H_BARS) {
        const prev = arr[arr.length - 1 - MOMENTUM_1H_BARS]!;
        const cur = arr[arr.length - 1]!;
        if (cur > prev) {
          positive += 1;
        }
      }
    }
    return positive;
  }

  /** Processes one candle line and returns the synchronous trading decision. */
  onCandle(candle: Candle): Decision {
    this.advanceStepIfNeeded(candle.t);
    this.settlePendingForAsset(candle.asset, candle.open);

    this.lastClose[candle.asset] = candle.close;
    const closeNum = Number(candle.close);
    const arr = this.history[candle.asset];
    arr.push(closeNum);

    const curEquity = this.equity();
    if (curEquity > this.peakEquity) {
      this.peakEquity = curEquity;
    }
    const ddBps =
      this.peakEquity > 0n
        ? Number(((this.peakEquity - curEquity) * 10000n) / this.peakEquity)
        : 0;
    if (ddBps >= PERMANENT_BRAKE_DD_BPS) {
      this.permanentBrake = true;
    }

    const elapsedSteps = Math.round((candle.t - this.firstT) / STEP_MS);
    const hasPendingSell = this.pending.some(
      (p) => p.side === 'sell' && p.asset === candle.asset
    );

    // 1. Evaluate exit for open position
    if (this.qty[candle.asset] > 0n && !hasPendingSell) {
      if (closeNum > this.peakPrice[candle.asset]) {
        this.peakPrice[candle.asset] = closeNum;
      }
      const entry = this.entryPrice[candle.asset];
      const peak = this.peakPrice[candle.asset];
      const pnlBps = entry > 0 ? ((closeNum - entry) / entry) * 10000 : 0;
      const peakPnlBps = entry > 0 ? ((peak - entry) / entry) * 10000 : 0;
      const fromPeakBps = peak > 0 ? ((peak - closeNum) / peak) * 10000 : 0;

      const hitSL = pnlBps <= -STOP_LOSS_BPS;
      const hitTP = pnlBps >= TAKE_PROFIT_BPS;
      const hitTrail = peakPnlBps >= TRAIL_ARM_BPS && fromPeakBps >= TRAILING_STOP_BPS;

      if (this.permanentBrake || hitSL || hitTP || hitTrail) {
        return this.tryQueueSellAll(candle.asset, this.classifyExit(hitSL, hitTP, hitTrail));
      }
      return { action: 'hold' };
    }

    // 2. Fallback probe near window end to guarantee >= 1 filled trade (checked before cooldown)
    if (this.filledTrades === 0 && this.pending.length === 0) {
      if (
        (elapsedSteps >= FALLBACK_STEP && candle.asset === 'ETH') ||
        elapsedSteps >= FALLBACK_BACKUP_STEP
      ) {
        return this.tryQueueBuy(candle.asset, FALLBACK_PCT, curEquity);
      }
    }

    // 3. Entry gates
    if (this.permanentBrake || ddBps >= NO_BUY_DD_BPS) {
      return { action: 'hold' };
    }
    if (this.stepBuys >= MAX_BUYS_PER_STEP || elapsedSteps >= ENTRY_CUTOFF_STEP) {
      return { action: 'hold' };
    }
    // Cooldown only gates new entries after position closure; open positions evaluate exits above.
    if (this.stepIndex - this.lastTradeStep[candle.asset] < this.cooldownBars[candle.asset]) {
      return { action: 'hold' };
    }
    if (arr.length < BREAKOUT_LOOKBACK_BARS + 1) {
      return { action: 'hold' };
    }

    let prevHigh = 0;
    const startIdx = arr.length - 1 - BREAKOUT_LOOKBACK_BARS;
    for (let i = startIdx; i < arr.length - 1; i++) {
      if (arr[i]! > prevHigh) {
        prevHigh = arr[i]!;
      }
    }
    if (prevHigh <= 0) {
      return { action: 'hold' };
    }

    const breakBps = ((closeNum - prevHigh) / prevHigh) * 10000;
    const prev1h = arr[arr.length - 1 - MOMENTUM_1H_BARS]!;
    const mom1hBps = prev1h > 0 ? ((closeNum - prev1h) / prev1h) * 10000 : 0;
    const prev1bar = arr[arr.length - 2]!;
    const barRetBps = prev1bar > 0 ? ((closeNum - prev1bar) / prev1bar) * 10000 : 0;

    if (
      breakBps >= BREAKOUT_BUFFER_BPS &&
      mom1hBps >= MOMENTUM_1H_MIN_BPS &&
      barRetBps >= MIN_BAR_RET_BPS &&
      this.count1hPositiveBreadth() >= MIN_BREADTH_ASSETS
    ) {
      const pct = ddBps >= HALF_SIZE_DD_BPS ? HALF_POSITION_PCT : BASE_POSITION_PCT;
      return this.tryQueueBuy(candle.asset, pct, curEquity);
    }

    return { action: 'hold' };
  }
}

/** Runs the lockstep stdin -> stdout JSON line loop until EOF. */
export async function runStdio(): Promise<void> {
  const bot = new BtcLedgerBot();
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  for await (const rawLine of rl) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const candle = parseCandleLine(trimmed);
    const decision: Decision = candle ? bot.onCandle(candle) : { action: 'hold' };
    process.stdout.write(`${formatDecision(decision)}\n`);
  }
}

const isEntrypoint =
  typeof process.argv[1] === 'string' &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);

if (isEntrypoint) {
  await runStdio();
}
