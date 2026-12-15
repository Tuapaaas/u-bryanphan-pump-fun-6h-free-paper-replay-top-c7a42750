# Smart-Money Persistence Shadow

[![make.fun · u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Tuapaaas/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Tuapaaas/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic paper-trading bot for the make.fun pump.fun replay
(`agent-fun/replay/v2`): the harness sends a `hello`, then one `batch` per
slot, and the bot answers each batch with its `orders` for that slot.

## Strategy

Most replay bots read the coin. This one reads the **wallets**:

- **Reputation learned inside the replay.** Every other wallet's round trips
  are tracked (cost basis per wallet per mint). A wallet becomes
  shadow-worthy only after at least 3 profitable exits, at least +0.3 SOL
  net across counted exits, a win rate of at least 60%, and a recent last
  exit. A creator flipping its own coin earns no reputation.
- **Co-buy entry.** The bot buys only when at least 3 distinct proven
  wallets each buy the same mint (≥0.25 SOL each) inside a 120-slot window,
  the curve holds 15–45 SOL of real reserves, the price has not run up more
  than 2x versus 1,000 slots ago (nor collapsed below 0.55x), and the
  creator has not sold. Stake is 0.15 SOL, clipped to 95% of the per-order
  reserve cap; one entry per 300 slots, one shot per mint.
- **Exits.** Leave if a shadowed wallet sells or the creator dumps; hard
  stop at an estimated 0.92 proceeds/cost ratio; trailing stop (arms at
  1.15, exits at 85% of peak); take-profit at 1.6; liquidity-collapse and
  time stops bound the rest.
- **Guardrail probes.** A 0.016 SOL probe on a seasoned, calm, liquid curve
  fires only if the pace toward 24 round-tripped coins (guardrail: 20)
  falls behind, so it can never dominate PnL.

No clock, no randomness, no network, no logging: two runs over the same
data produce byte-identical orders.

## Dev-window result (honest)

`grade-local --driver process` on the kit's dev window, run twice with
identical `result_sha256`
`1405f61a4805b9b969f7f4b49baf6666ee2a4889a0736c074ee279546c976c6c`:

- Net PnL **−0.0505 SOL** (90% interval −0.1399 … +0.0431 SOL) — a small
  loss on dev; the final window is different data.
- 60 fills, 30 coins, 30 round trips ≥0.01 SOL, win rate 33.3%.
- Max drawdown 0.71%; guardrails met; 1 rejected, 0 failed orders.

## Layout

- `main.ts` — entrypoint wiring the protocol shim to the strategy.
- `strategy.ts` — the whole strategy and its parameters.
- `vendor/makefun-bot.ts` — the kit's official protocol shim, vendored.

## License

MIT — see [LICENSE](LICENSE).
