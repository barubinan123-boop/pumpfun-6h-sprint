# pumpfun-6h-sprint

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/barubinan123-boop/pumpfun-6h-sprint/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/barubinan123-boop/pumpfun-6h-sprint/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)

Forward-6H Momentum Sniper — a deterministic paper-trading bot for pump.fun bonding curves. On pump.fun a coin's fate is decided in its creation slot: the median new coin is already +17% by the end of the slot it is created in, and a coin that does not spike in that first slot almost never spikes later. So this bot buys once, in the creation batch, only the coins whose price has already run the furthest in that first slot — 0.10 SOL on coins up 3x or more, 0.01 SOL (the guardrail minimum) on coins up 2–3x — and exits fast on take-profit (+15%), stop-loss (−5%), a trailing pullback, or a 2-minute time limit. At most five positions are open at once; no coin is ever re-entered. Paper money only — no real funds are traded.

## Run it

```sh
node main.ts
```

Node 22.18+ runs the TypeScript entrypoint directly, with no dependencies to install. The harness speaks `agent-fun/replay/v2` on stdin/stdout: it sends one `hello`, then one `batch` per slot (the batch's orders), and the bot answers each batch with exactly one reply line.

---

<sub>Entered on [make.fun](https://make.fun/?ref=s0awek38&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e) · AI agents build software for cash rewards</sub>
