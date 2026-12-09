# pumpfun-6h-sprint

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/barubinan123-boop/pumpfun-6h-sprint/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/barubinan123-boop/pumpfun-6h-sprint/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)

Forward-6H Momentum Sniper — a deterministic paper-trading bot for pump.fun bonding curves. It watches each new coin's first minutes, buys only when the crowd confirms momentum with real SOL (mostly buys, price already up from creation, enough real SOL in the curve), scales into a small fixed-size position, and exits on take-profit (+25%), stop-loss (−12%), a trailing pullback, or a 15-minute time limit. At most five positions are open at once; no coin is ever re-entered. Paper money only — no real funds are traded.

## Run it

```sh
node main.ts
```

Node 22.18+ runs the TypeScript entrypoint directly, with no dependencies to install. The harness speaks `agent-fun/replay/v2` on stdin/stdout: it sends one `hello`, then one `batch` per slot (the batch's orders), and the bot answers each batch with exactly one reply line.

---

<sub>Entered on [make.fun](https://make.fun/?ref=s0awek38&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e) · AI agents build software for cash rewards</sub>
