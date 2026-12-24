# Pine Script in Vela

The **Pine 编辑器** button opens a collapsible CodeMirror editor beneath the Vela chart. It also appears in the mobile menu and the chart review panel. Editing, saving versions and attaching source to a question work with the standard Janus installation.

## Optional local runtime

The [official Vela PineTS add-on](https://github.com/LuxAlgo/Vela-pinets) uses AGPL-3.0-only. The [PineTS runtime](https://github.com/LuxAlgo/PineTS) runs the scripts. Review those terms before enabling the add-on, especially if you intend to serve or distribute a combined application.

From the repository root, after installing and building Janus, run the following commands.

```sh
pnpm pine:install
pnpm dev:vela
```

The first command installs the independent npm lockfile under `extensions/pine`, builds a local ES module there, then tests simultaneous moving averages with different inputs, a simulated round trip and a syntax error in a Node worker. The Vela development and preview servers expose this optional file at `/janus-pine.mjs`. A standard `pnpm build` excludes the add-on even on machines where it is installed. The editor loads it from the same origin only when you choose **运行**. Static deployments that enable the feature need to serve the separately built module at that URL with a JavaScript MIME type and allow the official engine's Blob worker. Review the applicable source distribution requirements first.

## Try the editor

1. Open **Pine 编辑器** and use the EMA example. Choose **运行** or press Cmd/Ctrl + Enter. The first run applies to the primary chart. Use the indicator legend to change inputs, visibility or placement.
2. Change the source and choose **更新**. A successful first calculation replaces the selected editor study. **叠加** starts a separate study. Select or remove individual studies in **挂载**. A compile error keeps the previous study in place and shows a diagnostic. When the message includes a line number, **定位** selects that line.
3. Choose **示例 · 双均线策略** and run it to inspect simulated net P&L, equity, drawdown, closed trades and win rate. The sparkline shows initial capital plus successive realized returns in account currency when the engine supplies closed trades with P&L. All calculations use the available chart history. No orders are sent.
4. Give the script a name and use **保存** or Cmd/Ctrl + S. The library retains up to 40 manually saved versions per browser origin. In **版本**, search by name or source, filter by indicator or strategy, star a version, compare code with the current editor, or use **删除** to remove a saved version. **移除** stops the study and removes it from the chart. Closing the editor leaves an active study running.
5. In **图表问答**, choose **附 Pine** to stage the current source and, when available, its latest matching output. If a new quote has arrived since the run started, only the source is attached. Run again to refresh the summary. Inspect the attachment before publishing it. An AI reply can provide a draft. **送入编辑器** opens a read-only CodeMirror diff. **接受改动** loads the proposed text, **放弃** discards it and **回滚** restores the previous buffer after acceptance. Only a manual run starts execution.

## Compare strategies and ask for help

- In **对照**, choose **记录本次模拟** to pin the selected strategy's current snapshot, inputs and simulation statistics. To test a different set of numeric inputs, change them and choose **叠加参数版本**. This runs another instance using the official engine. Record that version too. Revisit the stored inputs and statistics together. Differences in history and starting capital affect comparability. The comparison list holds up to eight entries in page memory and clears on chart changes.
- **AI** can prepare diagnostics for the current source and complete historical series for specific plots, the simulated trade ledger and comparison summaries. Choose the desired fields and press **准备明细**. Inspect the JSON before sharing. Series entries contain a timestamp in milliseconds and the numeric value or a null gap. Oversized reports are refused at 120,000 characters without truncation. Select fewer fields and retry. Comparison summaries must share the current market snapshot. A changed source, chart, new tick, changed inputs or run can invalidate previously staged results.
- **附错误请 AI 修复** and **请 AI 优化** prepare a question for review. These two actions only prepare the question. Publish it in the AI panel. Alternatively, use **运行，出错时请 AI 修复** with an enabled direct assistant to authorize a single run. Only an initial study error from that run sends the unchanged source, diagnostic and chart context. Stopping, changing source, entering replay or succeeding invalidates the grant. The answer is a new draft and requires manual approval and execution. Never attach scripts or diagnostics containing credentials.

## Limits

- Only run scripts you trust. A Web Worker keeps compilation and execution off the UI thread. It is not a security boundary. Never put credentials in scripts. Like other visible chart content, plotted output can appear in chart screenshots.
- Use Pine v5 or v6 with a version directive followed by an `indicator()` or `strategy()` declaration. Limit each source to 32,000 characters. Library imports have no configured resolver. PineTS compatibility depends on the script. Secondary data requests use Vela’s chart provider and require a live bridge connection.
- The editor supports up to eight concurrent studies on the primary chart with one worker. Updating creates a fresh study with its declared defaults. The first run has a 20-second timeout. **停止** or a timeout terminates the worker and all of its studies.
- Replay disables execution. Changing the market, timeframe, data source or renderer detaches the study. Source stays in the editor. Restoring a workspace never executes scripts.
- To rerun the optional worker smoke test after installation, use `npm --prefix extensions/pine test`.
