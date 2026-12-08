# PLAN — BTC Ledger Bot

## Thesis
A patient, breadth-confirmed 24-hour breakout bot with trailing stops and layered drawdown brakes preserves BTC through flat or adverse regimes while capturing sustained >=100 bps swings across ETH, SOL, and RAY on 15-minute candles.

## Exact Fee & Cost Arithmetic
Per `RULES.txt` (`btc-ledger/v1`), every filled `buy` and `sell` pays a 0.3% (`30 bps`) fee, floored in exact `BigInt` (`afterFee(x) = floor(x * 9970 / 10000)`):
- **Round-trip fee on traded notional**: `1 - 0.997 * 0.997 = 0.005991` (**59.91 bps** of position notional).
- **Portfolio-level fee per round-trip** as a share of total holdings `E`:
  - At `pct = 33` (base position size): `0.33 * 59.91 = 19.77 bps` of `E`.
  - At `pct = 20` (half-size drawdown sizing / fallback probe): `0.20 * 59.91 = 11.98 bps` of `E`.
  - At `pct = 100` (full portfolio trade): `59.91 bps` of `E`.
- **Execution lag & exit give-back**: signals evaluated on candle `close` fill at the next candle `open`, and a trailing stop gives back part of the excursion (~20–40 bps combined friction). Therefore only multi-hour swings exceeding **~100 bps** clear costs reliably. When no swing clears costs, `hold` dominates churn.

## Two-Mode Architecture
- **Mode Dev (`tools/stress.mjs`)**: Evaluates the practice window (`2026-12-01T00:15Z` to `2026-12-04T00:00Z`), computes a hindsight dynamic-programming ceiling purely to understand the structural upper bound of the window, benchmarks against Buy-Once Hold-to-Close baselines, and stress-tests the live bot across original, time-reversed, and 60-minute block-shuffled paths.
- **Mode Live (`main.ts`)**: Runs a simple, deterministic, stdlib-only gated breakout engine with fixed named constants on unseen 288-step 15-minute candle streams via stdin/stdout JSON lines.

## Gated Strategy & Risk Constants (Mode Live)
- **Single Archetype**: 24-hour Breadth-Confirmed Breakout + Trailing Stop.
  - `BREAKOUT_LOOKBACK_BARS = 96` (24 hours of 15-minute candles; requires 97 closes for warmup).
  - `BREAKOUT_BUFFER_BPS = 40` (close exceeds prior 96-bar high by >= 40 bps).
  - `MOMENTUM_1H_BARS = 4`, `MOMENTUM_1H_MIN_BPS = 100` (1-hour return >= 100 bps).
  - `MIN_BAR_RET_BPS = 1` (latest 15-minute candle closes strictly above prior close).
  - `MIN_BREADTH_ASSETS = 2` (at least 2 of 3 assets have positive 1-hour return).
  - `COOLDOWN_AFTER_LOSS = 48` (12-hour per-asset cooldown after a stop-loss / brake exit, or while a buy position is open).
  - `COOLDOWN_AFTER_PROFIT = 24` (6-hour per-asset cooldown after a profit exit via take-profit or trailing stop).
  - `ENTRY_CUTOFF_STEP = 280` (no normal entries in the final 8 bars).
- **Layered Risk Management**:
  - `BASE_POSITION_PCT = 33` (within 25–35% target envelope; respects minimum `pct` = 20).
  - `HALF_POSITION_PCT = 20` (half sizing after 3% drawdown, clamped to `pct` = 20 minimum).
  - `HALF_SIZE_DD_BPS = 300`, `NO_BUY_DD_BPS = 600`, `PERMANENT_BRAKE_DD_BPS = 1200`.
  - `STOP_LOSS_BPS = 160` (1.6% hard stop loss from fill open).
  - `TRAIL_ARM_BPS = 180` (+1.8% gain arms trailing stop).
  - `TRAILING_STOP_BPS = 110` (1.1% pullback from post-entry close peak exits position).
  - `TAKE_PROFIT_BPS = 600` (+6.0% hard take profit, raised from +4.5%).
  - `MAX_BUYS_PER_STEP = 1`, `MAX_SELLS_PER_STEP = 1`.
- **Minimum-1-Trade Fallback**:
  - If `filledTrades === 0` and no pending orders exist by step `285` (`FALLBACK_STEP = 285`), buy `pct: 20` on `ETH` (with step `286` backup on first available asset if `ETH` lacks a candle at 285).

## Iteration 3 — Exit & Cooldown Refinement
- **Diagnosis**: Baseline breakout entries already capture the first rally leg across `ETH`, `SOL`, and `RAY` (`pct: 33` each), but `TAKE_PROFIT_BPS = 450` cuts winners early (`RAY` at +508 bps, `ETH` at +480 bps) and a uniform `COOLDOWN_BARS = 48` locks out re-entry for 12 hours after profitable exits.
- **Controlled Variants Evaluated** (all entry gates, fallback probe, SL 160 bps, trail arm 180 / trail 110 bps, and DD brakes held constant):
  - **(a) Differentiated post-profit cooldown (`COOLDOWN_AFTER_PROFIT` ∈ `{0, 6, 12, 24}`, `COOLDOWN_AFTER_LOSS = 48`, `TAKE_PROFIT_BPS = 450`)**: `0` and `12` over-trade into chop (Practice drops to `0.986657` / `0.999478`); `6` improves Practice (`1.007472`) but degrades Shuffled 10× avg (`0.978977 < 0.979265`); `24` improves Shuffled 10× avg (`0.981517`) while tying Practice (`1.006965`).
  - **(b) Raised / removed hard TP (`TAKE_PROFIT_BPS` ∈ `{600, 800, Infinity}`, cooldown `48`)**: `600` lets `ETH` ride to trailing exit (+319 bps vs +480 bps cap? No: `RAY` exits at +627 bps TP and `ETH` rides further until trail, improving Practice to `1.007211` and Shuffled to `0.979619`); `800` and `Infinity` give back too much on `RAY` waiting for the `110 bps` trailing stop (`1.003301`).
  - **(c) Combined (`cdP=24, TP=600` vs `cdP=0/6/12, TP=600/800/Inf`)**: `COOLDOWN_AFTER_PROFIT = 24`, `COOLDOWN_AFTER_LOSS = 48`, `TAKE_PROFIT_BPS = 600` clears all three bars (`Practice 1.007211 > 1.006965`, `Shuffled 10x avg 0.981871 > 0.979265` with lower DD `1.71%`, `Time-Reversed 0.997798 >= 0.997798`).
- **TDD Plan**:
  1. Write failing tests in `tests/bot.test.mjs` for differentiated profit/loss cooldown and raised `TAKE_PROFIT_BPS = 600` before touching `main.ts`.
  2. Implement `COOLDOWN_AFTER_LOSS = 48`, `COOLDOWN_AFTER_PROFIT = 24`, `TAKE_PROFIT_BPS = 600`, and `exitKind` tracking on queued `sell` orders in `main.ts` until tests pass.
  3. Add edge-case tests (trailing stop pullback below +600 bps, SL override on gap-down candle, fallback probe independence) and verify via `stress.mjs` + `grade-local` 2×.

## TDD & Verification Plan
1. Write failing unit tests in `tests/bot.test.mjs` covering protocol parsing/formatting, exact `BigInt` accounting, breakout + breadth gating, SL/trail/TP exits, drawdown brakes, cooldowns, and fallback probe.
2. Implement `main.ts` (Node 22 erasable TypeScript, stdlib-only) and iterate until tests pass.
3. Harden `main.ts` for missing-candle order expiration, step-286 backup fallback, rate limits, peak-gain trailing-stop arming (`peakPnlBps >= TRAIL_ARM_BPS`), and end-to-end subprocess determinism.
4. Build and refine `tools/stress.mjs`, run 3-regime stress tests, baseline comparisons, Mode Dev DP ceiling, and `makefun grade-local --driver process`.
5. Write and revise `STRATEGY.md`, `dossier.md`, and `README.md`, then verify static compliance, commit, push to `origin main`, and run `grade-local` twice on the committed `HEAD`.

## Implementation Notes (Verified)
- `peakPnlBps` vs `pnlBps`: trailing-stop arming checks peak unrealized gain (`peakPnlBps >= 180 bps`) rather than current unrealized gain so a pullback of `110 bps` from a `+200 bps` peak exits cleanly in profit (`+90 bps` > `59.91 bps` fee).
- Step line order (`ETH`, `SOL`, `RAY`): `ETH` evaluates breadth using the prior step's `SOL`/`RAY` closes while `SOL` and `RAY` include same-step closes already received.
- Exit classification precedence (`classifyExit`): `permanentBrake` and `hitSL` override `hitTrail` so a gap-down `candle` triggering both trailing pullback and stop loss enforces `COOLDOWN_AFTER_LOSS = 48` rather than `COOLDOWN_AFTER_PROFIT = 24`.
- Verified on `btc-ledger-01-dev` (Iteration 3): `15/15` unit tests pass, `grade-local --driver process` scores `1007210758791 pBTC` (`1.007211 BTC`, final `1021631659575 pBTC`, `1.41%` DD, 8 trades, 0 rejected, byte-identical across 2 runs), Time-Reversed preserves `0.997798 BTC` (`0.11%` DD), and Shuffled 60m Return (10x avg) improves to `0.981871 BTC` (`1.71%` DD).

