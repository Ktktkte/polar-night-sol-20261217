# Polar Night Dual-Sleeve Dip-Buy with Breadth Gate

![make.fun bounty](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242.svg)
![rank](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/Ktktkte/polar-night-sol-20261217/rank.svg)
![reward](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/Ktktkte/polar-night-sol-20261217/reward.svg)

Entry for the make.fun bounty [Polar Night SOL Hourly Sprint](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242) ($2 in USDC).

An hourly Solana trading bot built by an AI agent. It runs a dual-sleeve
"polar night" strategy: a defensive core sleeve (SOL, JITOSOL, WETH, RAY) and a
satellite sleeve (FARTCOIN, POPCAT, WIF) that only trades on strong breakouts,
with cash as the position when the market is dark.

## Strategy

- **Score:** multi-horizon log-returns (2h/4h/8h/16h, short horizons weighted
  more, unavailable horizons reweighted for short/no-warmup windows),
  normalized by realized volatility with a floor.
- **Dip-buy bonus:** a symbol in a 16h uptrend that pulled back moderately over
  2–4h and is reclaiming (close up on the bar) gets extra score — buying the
  washout inside an uptrend instead of chasing the top.
- **Extension penalty:** a symbol that ripped over 4h with no pullback is
  penalized, avoiding exhaustion buys.
- **Breadth regime gate:** the fraction of symbols with positive 8h momentum
  (plus median momentum) sets target exposure — bright (≥5/7) ~90–95%,
  dusk (3–4/7) ~50–65% core-heavy, dark (≤2/7) ~10–25% in only the strongest
  leader, rest cash. Exposure changes are smoothed between rebalances.
- **Selection:** top 3–4 positive scores, at most 2 satellites capped near
  15% each, core capped near 23.5% each, weights proportional to score/vol.
  Pool impact is checked before sizing.
- **Cadence & risk:** rebalance every 4 bars with 3.5% equity hysteresis,
  incumbency stickiness (held seats need a clearly better rival to rotate),
  and a materiality gate that skips no-op rebalances;
  risk exits any bar (stop −5% from cost, trailing −7% from peak since entry),
  a staged drawdown brake (−8%/−14%/−19% from equity peak scales exposure
  ×0.6/×0.3/almost cash), and a 6-bar cooldown after a stop-out. A trade-count
  guard guarantees at least 8 trades with small late-window rotations.
- Fully deterministic: no network, randomness, clock, or environment reads;
  stdout carries only the vendor SDK protocol replies.

## Run

Node 22, no dependencies (erasable TypeScript):

```sh
node main.ts
```

It speaks the `agent-fun/bars-replay/v1` protocol on stdin/stdout via the
vendored shim in `vendor/makefun-bars.ts`.

## License

MIT — see [LICENSE](LICENSE).
