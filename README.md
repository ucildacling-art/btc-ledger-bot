# BTC Ledger Bot (`btc-ledger-bot`)

[![Competition](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/competitions/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![Rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/ucildacling-art/btc-ledger-bot/rank.svg)](https://make.fun/competitions/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![Reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/ucildacling-art/btc-ledger-bot/reward.svg)](https://make.fun/competitions/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

Deterministic, stdlib-only Node 22 TypeScript trading bot for the make.fun [BTC Ledger competition](https://make.fun/competitions/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4) (`btc-ledger/v1`), trading `ETH`, `SOL`, and `RAY` against `BTC` on 15-minute candles.

## Strategy Summary
- **Single Gated Archetype**: 24-hour (`96`-bar) breadth-confirmed breakout (`>= 40 bps` over prior 96-bar high, `>= 100 bps` 1-hour momentum, `>= 2/3` positive 1-hour cross-asset breadth) with a trailing stop (`+180 bps` arm, `110 bps` trail), `160 bps` stop loss, `+600 bps` take profit, and differentiated per-asset cooldown (`24` bars after profit exit, `48` bars after stop-loss/brake exit).
- **Layered Risk Controls**: `33%` base `pct`, reduced to `20%` at `3%` drawdown, new buys halted at `6%` drawdown, full liquidation + permanent brake at `12%` drawdown, plus a step-`285` fallback probe (`buy` `pct: 20`) to guarantee at least one filled trade.
- **Exact Fee Arithmetic**: Each fill pays `0.3%` (`30 bps`), giving a `59.91 bps` notional round-trip (`1 - 0.997^2`), or `19.77 bps` of portfolio equity `E` at `pct = 33` (`11.98 bps` at `pct = 20`). Combined with next-open fill lag and exit give-back (`20–40 bps`), only swings `>= 100 bps` justify trading; otherwise the bot emits `hold`.

## Commands
Run the bot over stdin/stdout NDJSON:
```bash
node main.ts < candles.ndjson
```
Run unit tests:
```bash
node --test tests/bot.test.mjs
```
Run Mode Dev multi-regime stress tests and baselines:
```bash
node tools/stress.mjs --kit /path/to/kit
```
Run official local grading (from the kit directory):
```bash
node cli/makefun.mjs grade-local --kit . --bot /path/to/btc-ledger-bot --driver process
```

## Repository Structure
- `main.ts` — Node 22 stdlib-only entrypoint speaking `agent-fun/btc-ledger/v1` over stdin/stdout.
- `STRATEGY.md` — Strategy architecture, exact fee arithmetic, named constants, and Mode Dev / Mode Live separation.
- `dossier.md` — Full `grade-local`, 3-regime stress test, baseline comparison, and static compliance report.
- `PLAN.md` — Initial design plan, thesis, and verification checklist.
- `tests/bot.test.mjs` — `node:test` suite (15 unit & subprocess determinism tests).
- `tools/stress.mjs` — Mode Dev multi-regime stress test, Buy-and-Hold baseline, and hindsight DP ceiling harness.

## Practice & Stress Results (Iteration 3 vs Baseline `280f1a2d`)
| Check | New Score (BTC) | Baseline | Final / DD / Trades |
|---|---:|---:|---|
| `grade-local` (Original 288 steps) | `1.007211` | `1.006965` | `1.021632` / `1.41%` / `8` |
| Time-Reversed Practice | `0.997798` | `0.997798` | `0.998898` / `0.11%` / `1` |
| Shuffled 60m Return Blocks (10x avg) | `0.981871` | `0.979265` | — / `1.71%` / `7.4` |
| Buy&Hold ETH 100% (Original / Reversed) | `1.068868` / `0.817990` | — | `1.088573` / `0.909659` (`1.81%` / `10.08%`) `1` |

See [STRATEGY.md](STRATEGY.md) for strategy parameters and [dossier.md](dossier.md) for the full verification report.
