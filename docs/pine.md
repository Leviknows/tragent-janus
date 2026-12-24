# Pine Script in Vela

The **Pine 编辑器** button opens a collapsible CodeMirror editor beneath the Vela chart. It also appears in the mobile menu and the chart review panel. Editing, saving versions and attaching source to a question work with the standard Janus installation.

## Optional local runtime

The [official Vela PineTS add-on](https://github.com/LuxAlgo/Vela-pinets) uses AGPL-3.0-only. The [PineTS runtime](https://github.com/LuxAlgo/PineTS) runs the scripts. Review those terms before enabling the add-on, especially if you intend to serve or distribute a combined application.

From the repository root, after installing and building Janus, run the following commands.

```sh
pnpm pine:install
pnpm dev:vela
```

The first command installs the independent npm lockfile under `extensions/pine`, builds a local ES module there, then tests a moving average, a simulated round trip and a syntax error in a Node worker. The Vela development and preview servers expose this optional file at `/janus-pine.mjs`. A standard `pnpm build` excludes the add-on even on machines where it is installed. The editor loads it from the same origin only when you choose **运行**. Static deployments that enable the feature need to serve the separately built module at that URL with a JavaScript MIME type and allow the official engine's Blob worker. Review the applicable source distribution requirements first.

## Try the editor

1. Open **Pine 编辑器** and use the EMA example. Choose **运行** or press Cmd/Ctrl + Enter. The first run applies to the primary chart. Use the indicator legend to change inputs, visibility or placement.
2. Change the source and choose **更新**. A successful first calculation replaces the previous editor study. A compile error keeps the previous study in place and shows a diagnostic. When the message includes a line number, **定位** selects that line.
3. Choose **示例 · 双均线策略** and run it to inspect simulated net P&L, equity, drawdown, closed trades and win rate. The sparkline shows initial capital plus successive realized returns in account currency when the engine supplies closed trades with P&L. All calculations use the available chart history. No orders are sent.
4. Give the script a name and use **保存** or Cmd/Ctrl + S. The library retains up to 40 manually saved versions per browser origin. **删除** removes the matching saved version. **移除** stops the study and removes it from the chart. Closing the editor leaves an active study running.
5. In **图表问答**, choose **附 Pine** to stage the current source and, when available, its latest matching output. If a new quote has arrived since the run started, only the source is attached. Run again to refresh the summary. Inspect the attachment before publishing it. An AI reply can provide a draft. **送入编辑器** loads it for review. Only a manual run starts execution.

## Limits

- Only run scripts you trust. A Web Worker keeps compilation and execution off the UI thread. It is not a security boundary. Never put credentials in scripts. Like other visible chart content, plotted output can appear in chart screenshots.
- Use Pine v5 or v6 with a version directive followed by an `indicator()` or `strategy()` declaration. Limit each source to 32,000 characters. Library imports have no configured resolver. PineTS compatibility depends on the script. Secondary data requests use Vela’s chart provider and require a live bridge connection.
- The editor owns one active study on the primary chart. Updating creates a fresh study with its declared defaults. The first run has a 20-second timeout. **停止** ends both the pending calculation and any previous editor study.
- Replay disables execution. Changing the market, timeframe, data source or renderer detaches the study. Source stays in the editor. Restoring a workspace never executes scripts.
- To rerun the optional worker smoke test after installation, use `npm --prefix extensions/pine test`.
