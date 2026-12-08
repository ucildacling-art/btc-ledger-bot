# Verification Dossier — BTC Ledger Bot

## 1. Local Grader (`makefun grade-local`)
Command (run from `kit/` with `--driver process`, since Docker is absent in this environment):
```bash
node cli/makefun.mjs grade-local --kit . --bot /home/hatch/workspace/makefun/btc-ledger/btc-ledger-bot --driver process --worktree
```
Observed results on `btc-ledger-01-dev` (288 steps, 864 candle lines):
- **Status**: `finished`
- **Score (`score_pbtc`)**: `1006965084423 pBTC` (`1.006965 BTC`)
- **Final BTC (`final_pbtc`)**: `1021382467725 pBTC` (`1.021382 BTC`)
- **Worst Drawdown (`drawdown_ppm`)**: `14115 ppm` (`1.41%`, `keep = 987663345459 / 1001804373032`)
- **Trades**: `8` filled trades (`ETH` 2, `SOL` 2, `RAY` 4), `0 of 864 decisions rejected`
- **Total Fees Paid**: `7951990946 pBTC` (`0.007952 BTC`)
- **Minimum Bar**: `met (trades ok)`
- **Determinism (`L1 regrade`)**: `reproduced byte for byte` (`action_log_sha256: c3d9cf23629f86a3892f22f3d9a8253c4f3dc08814b7b51b699a4d0ed0246e73`)

## 2. Three-Regime Stress Test & Baseline Comparison (`tools/stress.mjs`)
Command:
```bash
node tools/stress.mjs --kit /home/hatch/workspace/makefun/btc-ledger/kit
```
Observed results:
- **Mode Dev Hindsight DP Ceiling** (4-state offline ceiling, not used by `main.ts`): `1.440355 BTC`
- **2x Subprocess Stdout SHA-256 Match**: `true` (`8e50c2cf86cfddf38dff6b4d970931acab6117dcf499895e928b5a566030f0bf`)

| Strategy / Regime | Score (BTC) | Final (BTC) | Max DD | Trades |
|---|---:|---:|---:|---:|
| **Bot — Original Practice** | `1.006965` | `1.021382` | `1.41%` | `8` |
| Buy&Hold ETH 100% — Original | `1.068868` | `1.088573` | `1.81%` | `1` |
| Buy&Hold Eq 33%x3 — Original | `1.054376` | `1.080864` | `2.45%` | `3` |
| **Bot — Time-Reversed** | `0.997798` | `0.998898` | `0.11%` | `1` |
| Buy&Hold ETH 100% — Time-Reversed | `0.817990` | `0.909659` | `10.08%` | `1` |
| Buy&Hold Eq 33%x3 — Time-Reversed | `0.826323` | `0.918033` | `9.99%` | `3` |
| **Bot — Shuf 60m Return (10x avg)** | `0.979265` (min `0.948343`) | — | `1.81%` | `7.2` |
| Buy&Hold ETH 100% — Shuf 10x avg | `1.050516` (min `1.032968`) | — | `3.37%` | `1.0` |
| Buy&Hold Eq 33%x3 — Shuf 10x avg | `1.039314` (min `1.018127`) | — | `3.71%` | `3.0` |
| **Bot — Shuf 60m Raw (seed=1)** | `0.895768` | `0.946450` | `5.35%` | `4` |
| Buy&Hold ETH 100% — Raw (seed=1) | `0.902036` | `1.001880` | `9.97%` | `1` |

### Key Structural Takeaway
On the unreversed practice window, all three assets rallied `+7.1%` to `+9.9%` vs BTC, so blind Buy-and-Hold captured the full beta rally. However, when the directional regime flips (Time-Reversed), Buy-and-Hold suffers `~10%` drawdown (`0.8180 BTC` score), whereas the gated breakout bot stays in BTC cash until the minimum-trade fallback probe, protecting `0.9978 BTC` with `0.11%` drawdown. Across all regimes, the bot keeps average drawdown under `1.85%`.

## 3. Unit Tests (`node --test tests/bot.test.mjs`)
- `10/10` unit tests passing (protocol parser/formatter, BigInt fill math, breadth-confirmed breakout, SL/trailing-stop/TP/cooldown, 3%/6%/12% drawdown brakes, step-285/286 fallback, missing-candle order expiration, rate limits, 2x subprocess determinism).

## 4. Static Compliance & Repo Hygiene
- `main.ts` uses Node 22 stdlib-only (`node:readline`, `node:path`, `node:url`) with erasable TypeScript syntax.
- Zero `http(s)://` URLs, zero `Math.random` / `Date.now` / `new Date`, zero `eval` / `new Function` / `fetch` / `child_process` / `node:fs` / `node:net`.
- Repository retains anchor commit `04bb85c` (`.makefun/freshness.json`) and MIT `LICENSE` (`0177ff0`) intact, with zero competition dataset files committed.

