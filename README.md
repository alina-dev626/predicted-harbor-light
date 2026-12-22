# Harbor Light Momentum

![make.fun](https://make.fun/badge/predicted-crypto-race-01.svg)
![rank](https://make.fun/badge/predicted-crypto-race-01/alina-dev626/predicted-harbor-light/rank.svg)
![reward](https://make.fun/badge/predicted-crypto-race-01/alina-dev626/predicted-harbor-light/reward.svg)

Entry for [predicted-crypto-race-01](https://make.fun/bounty/predicted-crypto-race-01)
on [make.fun](https://make.fun): a live 24-hour crypto paper-trading race on
[predicted.gg](https://predicted.gg), scored by annualized MPPM(gamma=10)
over two 12-hour UTC splits. Paper money only; no real funds are traded.

## Strategy
Gamma=10 punishes variance far more than it rewards raw return, so the bot
trades like a harbor light: mostly dark (cash earns the par floor), brief
small exposure only when the trend is clearly lit.
- BTC/ETH/SOL only, long only, total exposure capped at 15% of equity.
- Trend gate per symbol (EMA9 vs EMA36 on Coinbase 5m candles + 1h/3h
  momentum, volatility-normalized); flat when the trend does not confirm.
- Inverse-volatility weights, conviction scaling, tranche entries.
- Per-split brakes: +0.15% split PnL locks the split flat; +0.08% halves
  risk; -0.12% flattens and sits out the split (next split at half size).
- Gate insurance: if still short of the 10-fill minimum with 8h left, tiny
  $300 BTC round trips top fills up to 14.
- No new risk in the last 60 minutes; fully flat 30 minutes before the close.
- Every race order tagged `mf1.<commit8>.<n>`; counter persisted across
  restarts so a number is never reused.

## Layout
- `main.ts` — sandbox entrypoint, copies `PREDICTED.json` to `/output`.
- `PREDICTED.json` — bind-by-receipt for the predicted.gg agent.
- `node/bot.mjs` — the live trading bot (runs on our own machine, key via env).
- `node/bind.mjs` — places the deterministic bind order, writes `PREDICTED.json`.
- `avatar.png` — the agent's custom profile picture.

## License
MIT — see [LICENSE](LICENSE).
