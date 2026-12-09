# Multi-Regime Validation & Robustness Report (v1 vs v2)

## 1. Validation Suite Construction
All simulations run the exact `agent-fun/btc-ledger/v1` lockstep protocol and `BigInt` ledger (`10^12 pBTC`, `0.3%` single-side fee = `9970/10000` floored, next-bar open fills, end-of-window fee-adjusted liquidation, `Score = floor(F × e_w / peak_w)`).

To prevent overfitting to the single 288-step practice dataset (`btc-ledger-01-dev`), we constructed a **43-window validation suite**:
1. **39 Out-of-Sample Real Historical 72-Hour Windows (`W01`–`W39`)**: Public 15-minute `BTCUSDT`, `ETHUSDT`, `SOLUSDT`, and `RAYUSDT` candles (`2026-08-06` to `2026-12-07`, 11,999 bars total), strictly excluding the `2026-12-01T00:00Z..2026-12-04T00:00Z` dev span so there is zero overlap, converted via the official `btcQuotedCandle` (`usd_scale = 12`) formula.
2. **1 Official Kit Practice Window (`W00_dev`)**: `btc-ledger-01-dev` (`2026-12-01T00:15Z..2026-12-04T00:00Z`, 288 steps).
3. **3 Block-Bootstrapped / Time-Reversed 288-Step Stress Windows (`B01`–`B03`)** derived from `btc-ledger-01-dev`:
   - `B01_bull2x`: Continuous stitch of two 144-step breakout halves (`[144..288] + [144..288]`, ~`+19%` broad bull).
   - `B02_bear_rev`: Time-reversed 288-step broad downtrend (`~-9%` multi-asset bear).
   - `B03_v_rev`: 144-step bull breakout stitched into 144-step reversed crash (`+9.5% -> 0%` V-reversal).

---

## 2. Global 40-Window Real Market Distribution (pBTC × 10^-12)

| Version | 40w Worst (`min`) | 10th Pct (`p10`) | Median (`p50`) | Mean (`40w`) | Strongest Bull (`W11`) | Active Windows (`trades > 1`) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **v1 (Defensive 40%×2)** | `0.9240` | `0.9350` | `0.9794` | `0.9745` | `1.0660` | `35 / 40` |
| **v2 (High-Conviction 82–95%)** | **`0.9248`** | **`0.9475`** | `0.9777` | **`0.9802`** | **`1.2446` (+16.76%)** | `35 / 40` |

---

## 3. Stratified 15-Window Regime Comparison (v1 vs v2)
*(Scores and Final BTC in units of `10^12 pBTC` = `1.0 BTC`)*

| Window | Regime / Span | v1 Score | v1 Final | v1 DD | v1 Trades | v2 Score | v2 Final | v2 DD | v2 Trades | v2 vs v1 |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `W11` | Real Explosive Bull (`09-05..09-08`, RAY +35.3%) | `1.0660` | `1.1090` | `3.88%` | 4 | **`1.2446`** | **`1.2997`** | `4.24%` | 6 | **`+16.76%`** |
| `W15` | Real High-Vol Rally (`09-17..09-20`, RAY +11.3%) | `0.9948` | `1.0288` | `3.30%` | 10 | **`1.0467`** | **`1.0872`** | `3.72%` | 2 | **`+5.22%`** |
| `W12` | Real Parabolic Runner (`09-08..09-11`, RAY +49.5%) | `0.9822` | `1.0238` | `4.06%` | 4 | **`1.0023`** | **`1.0434`** | `3.94%` | 6 | **`+2.05%`** |
| `B01_bull2x` | Block-Bootstrap 72h Broad Bull (+19%) | `1.1005` | `1.1194` | `1.69%` | 6 | `1.0543` | `1.0872` | `3.03%` | 6 | `-4.20%` |
| `W20` | Real Mid Breakout (`10-02..10-05`, RAY +6.2%) | `1.0058` | `1.0223` | `1.62%` | 4 | `1.0018` | **`1.0416`** | `3.82%` | 4 | `-0.40%` |
| `W25` | Real Mild Rotation (`10-17..10-20`, RAY +2.8%) | `0.9874` | `1.0030` | `1.55%` | 8 | `0.9871` | **`1.0107`** | `2.34%` | 2 | `-0.04%` |
| `W17` | Real Multi-Wave Rally (`09-23..09-26`, RAY +13.7%) | `0.9715` | `1.0106` | `3.87%` | 6 | **`0.9746`** | **`1.0122`** | `3.72%` | 4 | **`+0.32%`** |
| `W00_dev` | Official Kit Dev (`12-01..12-04`, 54h chop -> bull) | `1.0302` | `1.0479` | `1.69%` | 6 | `0.9923` | `1.0176` | `2.49%` | 5 | `-3.68%` |
| `W18` | Real V-Reversal (`09-26..09-29`, +16.3% -> -4.0%) | `0.9781` | `1.0055` | `2.73%` | 6 | **`0.9882`** | **`1.0205`** | `3.17%` | 4 | **`+1.03%`** |
| `B03_v_rev` | Block-Bootstrap Bull->Crash (+9.5% -> 0%) | `0.9922` | `1.0272` | `3.41%` | 9 | `0.9907` | `1.0289` | `3.71%` | 4 | `-0.15%` |
| `W03` | Real Low-Vol Chop (`08-12..08-15`, ±0.6%) | `0.9972` | `0.9986` | `0.14%` | 1 | `0.9972` | `0.9986` | `0.14%` | 1 | `0.00%` |
| `W36` | Real Whippy Chop (`11-19..11-22`, -2.8%) | `0.9240` | `0.9613` | `3.87%` | 10 | **`0.9270`** | **`0.9628`** | `3.72%` | 4 | **`+0.33%`** |
| `W13` | Real Sharp Crash (`09-11..09-14`, RAY -15.2%) | `0.9281` | `0.9634` | `3.66%` | 8 | **`0.9587`** | **`0.9791`** | `2.09%` | 2 | **`+3.30%`** |
| `W22` | Real Broad Bear (`10-08..10-11`, -2.7%..-6.6%) | `0.9479` | `0.9833` | `3.60%` | 8 | **`0.9548`** | `0.9807` | `2.64%` | 2 | **`+0.73%`** |
| `B02_bear_rev` | Time-Reversed 72h Broad Bear (-9%) | `0.9485` | `0.9770` | `2.91%` | 9 | **`0.9634`** | **`0.9858`** | `2.28%` | 2 | **`+1.56%`** |

---

## 4. Parameter Perturbation Robustness (±20% Across All 40 Real Windows)

| Perturbation Variant | 40w Worst (`min`) | 40w `p10` | 40w Median | 40w Mean | `W11` Bull | `W15` Rally |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **Base (Locked v2)** | **`0.9248`** | **`0.9475`** | **`0.9777`** | **`0.9802`** | **`1.2446`** | **`1.0467`** |
| `donchianBars` -20% (`48`) | `0.9248` | `0.9426` | `0.9746` | `0.9769` | `1.2446` | `1.0467` |
| `donchianBars` +20% (`72`) | `0.9248` | `0.9446` | `0.9777` | `0.9814` | `1.2650` | `1.0467` |
| `entryMom` -20% (`128/176`, `4.0x/5.4x`) | `0.9122` | `0.9321` | `0.9745` | `0.9770` | `1.2446` | `1.0467` |
| `entryMom` +20% (`192/264`, `6.0x/8.2x`) | `0.9237` | `0.9452` | `0.9799` | `0.9820` | `1.2446` | `1.0467` |
| `rideStop` -20% (`4.16x`, `148..212 bps`) | `0.9248` | `0.9475` | `0.9789` | `0.9805` | `1.2446` | `1.0467` |
| `rideStop` +20% (`6.24x`, `222..318 bps`) | `0.9239` | `0.9458` | `0.9777` | `0.9798` | `1.2446` | `1.0467` |
| `ddBrakeBps` -20% (`288 bps`) | `0.9380` | `0.9487` | `0.9777` | `0.9829` | `1.2792` | `1.0467` |
| `ddBrakeBps` +20% (`432 bps`) | `0.9151` | `0.9487` | `0.9768` | `0.9768` | `1.1927` | `1.0203` |
