# Strategy: Breadth-Confirmed Breakout with Adaptive Trailing Stop

## Overview
The bot starts with 1.0 BTC (`1,000,000,000,000 pBTC`) and trades `ETH`, `SOL`, and `RAY` against `BTC` on 15-minute candles (`agent-fun/btc-ledger/v1`). Because each round-trip trade costs `0.6%` (`0.3%` buy + `0.3%` sell) and the competition scores `Final BTC × (1 − Worst Drawdown)`, the strategy is designed for **low turnover**, **broad trend confirmation**, and **tight drawdown control**.

## Entry Rules
A `buy` (40% of total equity, max 2 concurrent positions) triggers only when all of the following hold:
1. **Trend alignment**: `EMA(6) > EMA(18)`, `close > EMA(6)`, and `EMA(18)` is strictly rising over the last 4 bars.
2. **Market breadth**: At least 2 of the 3 assets (`ETH`, `SOL`, `RAY`) have `EMA(6) > EMA(18)`, filtering out isolated single-coin spikes in choppy regimes.
3. **Breakout & trend efficiency**: Price breaks above its 18-bar high with 12-bar momentum `>= +165 bps` (well above the 60 bps round-trip fee) and Kaufman Efficiency Ratio `ER(12) >= 0.45`.
4. **Risk gates**: Asset is not in post-exit cooldown (8 bars) and portfolio drawdown is below `350 bps` (`3.5%`).
5. **Minimum trade guarantee**: If 0 trades have filled by step 278, a 20% probe on `ETH` ensures the competition's `minTrades >= 1` requirement is met.

## Exit Rules
A `sell` (100% of the position) triggers when any of the following occurs:
1. **Volatility-adaptive trailing stop**: Price drops from peak-since-entry by `max(160 bps, 3.0 × ATR(12) bps)`.
2. **Trend reversal**: `EMA(6) < EMA(18)` and 12-bar momentum `< -25 bps`.
3. **Portfolio drawdown brake**: Portfolio drawdown from peak equity reaches `>= 350 bps` (`3.5%`).
