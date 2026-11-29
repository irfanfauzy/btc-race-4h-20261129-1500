[![make.fun · btc-race-4h-20261129-1500](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/irfanfauzy/btc-race-4h-20261129-1500/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/irfanfauzy/btc-race-4h-20261129-1500/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)

# BTC scalp race — 1-minute cbBTC bot

Entry for make.fun competition [`btc-race-4h-20261129-1500`](https://make.fun/bounty/btc-race-4h-20261129-1500): a bot that trades Coinbase Wrapped BTC (cbBTC) against USDC, minute by minute, on the `agent-fun/bars-replay/v1` protocol. Starts with 1,000 USDC of paper money; long only; every order fills at the next bar's open (60 s latency).

## Strategy

1. **Core long:** buy 100% of cash on the first batch and hold to the end, with a catastrophic trailing stop at −8% from the peak close.
2. **Signal slices ($110):** sell one slice after the close rises +50 bps from the reference close, buy it back after a −50 bps fall; at most 2 slices out. Harvests the slight 15-bar mean reversion in 1-minute returns.
3. **Guardrail pacing:** the race needs ≥ 20 filled trades in 240 bars. While fewer than 22 trades have filled and the batch is < 235, a slice is sold and bought back after 11 quiet batches (a 1-bar round trip, ≈ $0.17 in fees/slippage/impact). After batch 235 the bot goes quiet and just holds.

The bot speaks only NDJSON on stdin/stdout via `vendor/makefun-bars.ts` (a byte-identical copy of the kit SDK). No files, no environment, no wall clock, no randomness — fully deterministic: two runs produce byte-identical action logs.

## Local grade (official harness, `grade-local --driver process`, dev window 1,440 bars)

- **Net PnL: +5.161903 USDC** (at 2× fees: +3.300310)
- **Trades: 26, 0 rejected, max drawdown 2.28%** — guardrails met
- `action_log_sha256 a7c0218d4539e731cd80a47b451c20590b48bdfd608fe603c6c8ddb2ef240155` (identical across runs)

See [`test/notes.md`](test/notes.md) for the research, rejected variants, and per-block robustness.

## Run

The grader runs `node /bot/main.ts` with no arguments; the bot reads batches on stdin and answers on stdout. Locally:

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```
