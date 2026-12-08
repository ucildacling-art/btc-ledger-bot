# Verification Dossier — BTC Ledger Bot

## 1. Local Grader (`makefun grade-local`)
Command (run from `kit/` with `--driver process`, since Docker is absent in this environment):
```bash
node cli/makefun.mjs grade-local --kit . --bot /home/hatch/workspace/makefun/btc-ledger/btc-ledger-bot --driver process --worktree
```
Observed results on `btc-ledger-01-dev` (288 steps, 864 candle lines):
- **Status**: `finished`
- **Score (`score_pbtc`)**: `1007210758791 pBTC` (`1.007211 BTC`, up from baseline `1.006965 BTC`)
- **Final BTC (`final_pbtc`)**: `1021631659575 pBTC` (`1.021632 BTC`, up from `1.021382 BTC`)
- **Worst Drawdown (`drawdown_ppm`)**: `14115 ppm` (`1.41%`, `keep = 987663345459 / 1001804373032`)
- **Trades**: `8` filled trades (`ETH` 2, `SOL` 2, `RAY` 4), `0 of 864 decisions rejected`
- **Total Fees Paid**: `7952740771 pBTC` (`0.007953 BTC`)
- **Minimum Bar**: `met (trades ok)`
- **Determinism (`L1 regrade`)**: `reproduced byte for byte` (`action_log_sha256: 090d7f31b33503c0542f5690edbb280970db2ce523802d19ac214164a648fa4d`, `result_sha256: 1e9bfa62a2d2cde28dc7d2eb9774907d5cf18584ea511249312e70d893a09589`)

## 2. Three-Regime Stress Test & Baseline Comparison (`tools/stress.mjs`)
Command:
```bash
node tools/stress.mjs --kit /home/hatch/workspace/makefun/btc-ledger/kit
```
Observed results:
- **Mode Dev Hindsight DP Ceiling** (4-state offline ceiling, not used by `main.ts`): `1.440355 BTC`
- **2x Subprocess Stdout SHA-256 Match**: `true` (`85e71c9d3d687242cc7943ab85e0604e19ac7ee7d964658747a3f6805de86ba3`)

| Strategy / Regime | Score (BTC) | Final (BTC) | Max DD | Trades |
|---|---:|---:|---:|---:|
| **Bot — Original Practice (Iter 3)** | `1.007211` | `1.021632` | `1.41%` | `8` |
| Baseline (`280f1a2d`) — Original | `1.006965` | `1.021382` | `1.41%` | `8` |
| Buy&Hold ETH 100% — Original | `1.068868` | `1.088573` | `1.81%` | `1` |
| Buy&Hold Eq 33%x3 — Original | `1.054376` | `1.080864` | `2.45%` | `3` |
| **Bot — Time-Reversed (Iter 3)** | `0.997798` | `0.998898` | `0.11%` | `1` |
| Buy&Hold ETH 100% — Time-Reversed | `0.817990` | `0.909659` | `10.08%` | `1` |
| Buy&Hold Eq 33%x3 — Time-Reversed | `0.826323` | `0.918033` | `9.99%` | `3` |
| **Bot — Shuf 60m Return (10x avg, Iter 3)** | `0.981871` (min `0.948343`) | — | `1.71%` | `7.4` |
| Baseline (`280f1a2d`) — Shuf 10x avg | `0.979265` (min `0.948343`) | — | `1.81%` | `7.2` |
| Buy&Hold ETH 100% — Shuf 10x avg | `1.050516` (min `1.032968`) | — | `3.37%` | `1.0` |
| Buy&Hold Eq 33%x3 — Shuf 10x avg | `1.039314` (min `1.018127`) | — | `3.71%` | `3.0` |
| **Bot — Shuf 60m Raw (seed=1, Iter 3)** | `0.895768` | `0.946450` | `5.35%` | `4` |
| Buy&Hold ETH 100% — Raw (seed=1) | `0.902036` | `1.001880` | `9.97%` | `1` |

### Key Structural Takeaway
On the unreversed practice window, all three assets rallied `+7.1%` to `+9.9%` vs BTC, so blind Buy-and-Hold captured the full beta rally. However, when the directional regime flips (Time-Reversed), Buy-and-Hold suffers `~10%` drawdown (`0.8180 BTC` score), whereas the gated breakout bot stays in BTC cash until the minimum-trade fallback probe, protecting `0.9978 BTC` with `0.11%` drawdown. Across all regimes, the bot keeps average drawdown under `1.75%`.

### Iteration 3 — Exit & Cooldown Ablation (vs Baseline `280f1a2d`)
All entry gates, fallback probe, SL (`160 bps`), trailing arm/trail (`180 / 110 bps`), DD brakes (`3% / 6% / 12%`), and rate limits (`1 / 1`) held identical; only `COOLDOWN_AFTER_PROFIT` (`cdP`, with `COOLDOWN_AFTER_LOSS = 48`) and `TAKE_PROFIT_BPS` (`TP`) were varied:

| Variant | Practice Score (DD, Trades) | Time-Reversed (DD, Trades) | Shuffled 60m Return 10x Avg (DD, Trades) | Raw Seed 1 | Acceptance Bar |
|---|---:|---:|---:|---:|---|
| Baseline (`cdP=48, TP=450`) | `1.006965` (`1.41%`, 8) | `0.997798` (`0.11%`, 1) | `0.979265` (`1.81%`, 7.2) | `0.895768` | Baseline |
| `(a) cdP=0, TP=450` | `0.986657` (`2.25%`, 13) | `0.997798` (`0.11%`, 1) | `0.980145` (`1.78%`, 7.9) | `0.895768` | FAIL (Practice) |
| `(a) cdP=6, TP=450` | `1.007472` (`1.41%`, 11) | `0.997798` (`0.11%`, 1) | `0.978977` (`1.81%`, 7.9) | `0.895768` | FAIL (Shuffled) |
| `(a) cdP=12, TP=450` | `0.999478` (`1.41%`, 10) | `0.997798` (`0.11%`, 1) | `0.978977` (`1.81%`, 7.9) | `0.895768` | FAIL (Practice, Shuffled) |
| `(a) cdP=24, TP=450` | `1.006965` (`1.41%`, 8) | `0.997798` (`0.11%`, 1) | `0.981517` (`1.71%`, 7.5) | `0.895768` | FAIL (Practice tie) |
| `(b) cdP=48, TP=600` | `1.007211` (`1.41%`, 8) | `0.997798` (`0.11%`, 1) | `0.979619` (`1.81%`, 7.1) | `0.895768` | PASS |
| `(b) cdP=48, TP=800` | `1.003301` (`1.41%`, 8) | `0.997798` (`0.11%`, 1) | `0.979281` (`1.81%`, 7.1) | `0.895768` | FAIL (Practice) |
| `(b) cdP=48, TP=Inf` | `1.003301` (`1.41%`, 8) | `0.997798` (`0.11%`, 1) | `0.979281` (`1.81%`, 7.1) | `0.895768` | FAIL (Practice) |
| `(c) cdP=0 / 6, TP=600` | `1.006836` (`1.50%`, 11) | `0.997798` (`0.11%`, 1) | `0.980499` / `0.979331` | `0.895768` | FAIL (Practice) |
| `(c) cdP=12, TP=600` | `0.996468` (`1.73%`, 10) | `0.997798` (`0.11%`, 1) | `0.979331` (`1.81%`, 7.8) | `0.895768` | FAIL (Practice) |
| `(c) cdP=6 / 12, TP=800 / Inf` | `0.999034` / `0.988746` | `0.997798` (`0.11%`, 1) | `0.978993` (`1.81%`, 7.8) | `0.895768` | FAIL |
| **`(c) cdP=24, TP=600`** | **`1.007211`** (`1.41%`, 8) | **`0.997798`** (`0.11%`, 1) | **`0.981871`** (`1.71%`, 7.4) | **`0.895768`** | **PASS (selected)** |

## 3. Unit Tests (`node --test tests/bot.test.mjs`)
- `15/15` unit tests passing (protocol parser/formatter, BigInt fill math, breadth-confirmed breakout, SL/trailing-stop/TP, differentiated 24-bar profit vs 48-bar loss cooldown, `+600 bps` TP holding behavior, gap-down SL override over trailing stop, 3%/6%/12% drawdown brakes, step-285/286 fallback independence, missing-candle order expiration, rate limits, 2x subprocess determinism).

## 4. Static Compliance & Repo Hygiene
- `main.ts` uses Node 22 stdlib-only (`node:readline`, `node:path`, `node:url`) with erasable TypeScript syntax.
- Zero `http(s)://` URLs, zero `Math.random` / `Date.now` / `new Date`, zero `eval` / `new Function` / `fetch` / `child_process` / `node:fs` / `node:net`.
- Repository retains anchor commit `04bb85c` (`.makefun/freshness.json`) and MIT `LICENSE` (`0177ff0`) intact, with zero competition dataset files committed.

