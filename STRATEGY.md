# Strategy — BTC Ledger Bot (`main.ts`)

## Overview & Single Archetype
`main.ts` implements a single, patient, gated strategy for `btc-ledger/v1`: **24-Hour Breadth-Confirmed Breakout + Trailing Stop** across `ETH`, `SOL`, and `RAY` quoted in `BTC` on 15-minute candles. It never mixes competing entry archetypes, never trades on noisy single-bar moves, and defaults to `hold` whenever breadth, momentum, or drawdown gates are not satisfied.

## Fee & Cost Arithmetic
Per `RULES.txt`, every fill pays `0.3%` (`30 bps`), floored in exact `BigInt` (`floor(amount * 9970 / 10000)`):
- **Single-leg fee**: `30.00 bps` of trade notional.
- **Notional round-trip fee**: `1 - 0.997 * 0.997 = 0.005991` (**59.91 bps** of traded notional).
- **Portfolio-level fee per round-trip** (as bps of total equity `E`):
  - `pct = 33` (base position size): `0.33 * 59.91 = 19.77 bps` of `E`.
  - `pct = 20` (half-size drawdown mode / fallback probe): `0.20 * 59.91 = 11.98 bps` of `E`.
  - `pct = 100` (full portfolio notional): `59.91 bps` of `E`.
- **Total friction hurdle**: Combining `59.91 bps` round-trip fee with ~20–40 bps from next-candle `open` fill lag and trailing-stop give-back requires an expected swing **>= 100 bps** to clear costs.

## Concrete Named Constants (`main.ts`)
| Constant | Value | Rationale |
|---|---|---|
| `BREAKOUT_LOOKBACK_BARS` | `96` | 24-hour rolling high (`96 * 15m`), ignoring intra-day noise |
| `BREAKOUT_BUFFER_BPS` | `40` | Close must clear prior 96-bar high by `>= 40 bps` |
| `MOMENTUM_1H_BARS` | `4` | 1-hour momentum horizon (`4 * 15m`) |
| `MOMENTUM_1H_MIN_BPS` | `100` | Minimum 1-hour return to clear the `~100 bps` cost hurdle |
| `MIN_BAR_RET_BPS` | `1` | Latest candle must close strictly above prior candle |
| `MIN_BREADTH_ASSETS` | `2` | At least 2 of 3 assets must have positive 1h return |
| `COOLDOWN_AFTER_LOSS` | `48` | 12-hour per-asset cooldown after a stop-loss or permanent-brake `sell` fill (and default while open) |
| `COOLDOWN_AFTER_PROFIT` | `24` | 6-hour per-asset cooldown after a take-profit or trailing-stop `sell` fill |
| `ENTRY_CUTOFF_STEP` | `280` | No new breakout buys in the final 8 candles of 288 |
| `BASE_POSITION_PCT` | `33` | Base allocation (`33%` of `E`, within 25–35% envelope) |
| `HALF_POSITION_PCT` | `20` | Reduced sizing after `3%` drawdown (respects `20%` min `pct`) |
| `HALF_SIZE_DD_BPS` | `300` | `3.0%` portfolio drawdown triggers half sizing |
| `NO_BUY_DD_BPS` | `600` | `6.0%` portfolio drawdown blocks all new buys |
| `PERMANENT_BRAKE_DD_BPS` | `1200` | `12.0%` drawdown exits all positions and halts buying |
| `STOP_LOSS_BPS` | `160` | `1.6%` hard stop loss from entry `open` |
| `TRAIL_ARM_BPS` | `180` | `+1.8%` peak gain (`3x` round-trip fee) arms trailing stop |
| `TRAILING_STOP_BPS` | `110` | `1.1%` pullback from post-entry peak triggers `sell` (`pct: 100`) |
| `TAKE_PROFIT_BPS` | `600` | `+6.0%` hard take-profit target (`10x` round-trip fee) |
| `MAX_BUYS_PER_STEP` / `MAX_SELLS_PER_STEP` | `1` / `1` | At most 1 buy and 1 sell queued per 15-minute step |
| `FALLBACK_STEP` / `FALLBACK_BACKUP_STEP` / `FALLBACK_PCT` | `285` / `286` / `20` | Guarantees `>= 1` filled trade before step 287 close |

## Execution & Order-Lifecycle Rules
1. **Step Arrival Order (`ETH`, `SOL`, `RAY`)**: Every incoming candle advances step state if `t` changed, drops any `ready` pending order from the previous step that received no candle (`no_candle`), promotes newly queued orders to `ready`, and settles matching `ready` orders at `candle.open` in exact `BigInt`.
2. **Trailing-Stop Arming & Differentiated Exit Cooldown**: The trailing stop arms once the post-entry close peak reaches `+180 bps` over entry `open` (`peakPnlBps >= TRAIL_ARM_BPS`), and triggers a full exit (`{"action":"sell","pct":100}`) as soon as price pulls back `>= 110 bps` from that peak (`fromPeakBps >= TRAILING_STOP_BPS`), while hard take-profit caps at `+600 bps`. Each queued `sell` records its `ExitKind`: `'profit'` (`hitTP` or `hitTrail` without `hitSL` or `permanentBrake`) sets `COOLDOWN_AFTER_PROFIT = 24` bars on fill, whereas `'loss'` (`hitSL` or `permanentBrake`) sets `COOLDOWN_AFTER_LOSS = 48` bars.
3. **Fallback Probe Guarantee**: If `filledTrades === 0` and no order is pending at step `285`, the bot queues a `20%` `buy` on `ETH` (or step `286` on the first available asset if `ETH` is missing), checked before the cooldown entry gate so `min_trades = 1` is always met while capping fee exposure to `11.98 bps` of equity.

## Two-Mode Separation
- **Mode Dev (`tools/stress.mjs`)**: Runs offline on the practice window (`btc-ledger-01-dev`) to compute the theoretical hindsight dynamic-programming ceiling (`1.440355 BTC`), compare against Buy-and-Hold baselines, and run multi-regime stress tests (original, time-reversed, and 60-minute block shuffles). None of the Mode Dev calculations are imported or used by `main.ts`.
- **Mode Live (`main.ts`)**: Pure online decision engine reading one candle JSON line at a time from `stdin` and writing one decision JSON line (`hold`, `buy`, or `sell` with integer `pct` 20–100) to `stdout`. Zero network calls, zero clocks, zero randomness, exact `BigInt` portfolio accounting.

## Stress-Test Summary (Mode Dev — Iteration 3 vs Baseline `280f1a2d`)
| Regime | New Score (BTC) | Baseline Score | New Final / DD / Trades | Buy&Hold ETH Score |
|---|---:|---:|---|---|
| Original Practice (288 steps) | `1.007211` | `1.006965` | `1.021632` / `1.41%` / `8` | `1.068868` (DD `1.81%`) |
| Time-Reversed Practice | `0.997798` | `0.997798` | `0.998898` / `0.11%` / `1` | `0.817990` (DD `10.08%`) |
| Shuffled 60m Return Blocks (10x avg) | `0.981871` | `0.979265` | — / `1.71%` / `7.4` | `1.050516` (DD `3.37%`) |
| Shuffled 60m Raw Blocks (seed 1) | `0.895768` | `0.895768` | `0.946450` / `5.35%` / `4` | `0.902036` (DD `9.97%`) |

Honest comparison: on Original Practice and Shuffled 60m Return (both net-upward windows where `ETH`/`SOL`/`RAY` rally `+7.1%` to `+9.9%` vs BTC), the bot still trails passive Buy&Hold ETH because it stays in BTC cash during choppy consolidation and waits for 24-hour breadth-confirmed breakouts. On Time-Reversed (bear market), it beats Buy&Hold ETH by `+17.98` percentage points (`0.997798` vs `0.817990`, `0.11%` vs `10.08%` DD). Raising `TAKE_PROFIT_BPS` from `450` to `600` avoids cutting strong breakouts prematurely (while `800`/`Infinity` hurt Practice at `1.003301` by giving back too much to the `110 bps` trailing stop), and `COOLDOWN_AFTER_PROFIT = 24` improves 10x shuffled robustness (`0.981871`, DD `1.71%`) without the whipsaw churn of `0/6/12`-bar profit cooldowns.

See [dossier.md](dossier.md) for the complete verification log and `grade-local` output.
