# Vela research and follow-up

Open the AI sidebar and expand **研究与跟踪** while the primary chart is selected. Results are local. Buttons labelled **请 AI 复核** prepare editable text in the question panel. You choose whether to publish it. A conditional AI request requires a separate, single-use authorization. The desk never submits orders.

## Watchlist scans

**自选扫描** reads the saved watchlist, including venue and product type. With an empty watchlist it reads the primary instrument. In live mode the existing market bridge supplies closed candles at one fixed scan cutoff. In the offline demo the data is synthetic and AI handoff is disabled. **停止** discards pending results and stops scheduling requests. Changing the watchlist, market, timeframe, layout, selected cell, connection or replay mode also invalidates the scan.

- **扫描自选** compares the 5-bar and 20-bar simple moving averages of closing prices on 15-minute, 1-hour and 4-hour frames. All three must point the same way for a directional match. The volume ratio is the last closed 15-minute candle’s volume divided by the previous 20 candles’ mean volume. A zero denominator gives no ratio. A breakout requires a close outside the preceding 20 highs or lows. Results are ordered by volume ratio.
- **生成日报** uses the last complete UTC day, reports advances, declines, unchanged instruments and mean open-to-close return, then ranks the full watchlist by that return. Each row includes the high and low of the preceding 20 completed days. Scan filters do not affect this report.
- A read needs 21 consecutive closed bars for each required frame. The panel and AI handoff show how many instruments had complete data. The panel lists missing or stale histories, rate limits and failed requests separately. A long AI handoff is capped at 4,000 characters and visibly marked as partial. The complete report remains in the panel.
- Each venue has a separate queue. Live requests start at least 300 ms apart within a venue. Rate-limited reads retry up to three times, honoring the server’s delay. A cooldown longer than five seconds skips that venue’s remaining reads for this scan. **停止** cancels pending waits immediately.

## Conditional review

In **条件复核**, choose a visible, shared line on the primary price pane, a proximity percentage and a minimum closed volume ratio for the primary timeframe. Vela evaluates the line at the timestamp of each new live candle update after arming. Timer refreshes, duplicate snapshots and out-of-order updates cannot trigger a review. If the exchange candle stream disconnects, the rule and its authorization are cancelled. Start tracking again after reconnection.

Set volume to zero to ignore volume, or choose **只看放量** to wait for the next qualifying close. Each rule stops after one match. Hiding, changing or removing the line invalidates the rule. Leaving the active live chart clears the rule and its evidence.

**此次命中后请 AI 自动复核** is optional. Select it before starting a rule and confirm the direct assistant for this one trigger. Declining confirmation leaves the rule off. On the first match, Janus consumes the permission before requesting an independent review of the trigger and chart with at most one shared line. It does not carry your draft, prior conversation, screenshots or Pine source. Stops, invalidated rules and failed requests never reuse the grant. Leave the option off for manual review.

**同时接收本图价格提醒** also keeps a short review list of newly fired, non-private price alerts for this market, independently of the volume rule. Only the price source, time, threshold and trigger price are used. Alert notes are omitted. The panel keeps up to six recent events in memory. It needs an open, connected page.

## Opinion journal

In **观点**, enter a thesis or explicitly copy the last answer for the current chart. The editor accepts up to 1,800 characters. Enter an invalidation note and optionally set a close-above or close-below threshold. Choose a validity period of 1, 7 or 30 days. **保存观点** saves this text, the time, current price, condition and expiry in local browser storage. No source, screenshot or AI response is automatically saved. Offline examples and live notes use separate journals per instrument and timeframe.

- **修订** starts a new version with a new price baseline and expiry. **复核** adds a dated outcome with a reason and preserves the existing baseline. **全部版本** shows the history. A journal holds up to 200 versions. Deletion removes all versions of the selected opinion.
- Only closed bars after the original timestamp and up to expiry can trip an automatic invalidation. The first observed breach is retained even after that candle leaves the chart. Percentage change uses the latest available close after the baseline. A manual review can record confirmation, rejection or withdrawal. Coverage is limited to the candles available in the active chart. Periods outside its retained history may be missing.
- Replay, a disconnected live bridge or a secondary cell suspends the desk. Unsaved drafts are cleared on a chart switch. Save before leaving the chart.
