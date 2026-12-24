# Ask an agent about a Vela chart

## Choose how to connect

**MCP.** [Pair a client](../README.md#connect-an-mcp-client) with `pnpm workbench:vela:dev` and open the paired URL. Choose **发布给 MCP**. Use **复制请求** in a client that needs a prompt to poll the bridge. A client can instead poll `get_chart_question` and answer automatically. Publishing through MCP alone does not launch a model.

**Direct chat.** Enable providers on the trusted server that starts the bridge. For a standalone preview, use one of the following examples from the repository root after building Janus. Open the printed `PREVIEW_URL`. The bare workbench URL is an offline demo.

```sh
JANUS_ASSISTANTS=codex,claude pnpm dev:vela
JANUS_LOCAL_MODELS='{"Local":{"port":11434,"model":"your-installed-model"}}' pnpm dev:vela
```

The same variables can be set in the environment of the paired MCP server. Choose a provider in **AI 客户端**. The page confirms the destination and attachments before sending. A local client can use a cloud service and may retain the submitted information.

- For Codex, install and sign in to a CLI that supports ephemeral, read-only `codex exec`, JSON events and the flags in [the provider adapter](../packages/mcp-server/src/assistant.ts). The panel receives completed message events. For Claude Code, use a CLI supporting bare mode and streamed JSON, with `ANTHROPIC_API_KEY` in the server environment. Keep credentials out of the UI and source files. CLI versions with incompatible options fail closed.
- A local chat provider must accept unauthenticated loopback POST requests to `/v1/chat/completions` and return OpenAI-compatible server-sent events. Use an image-capable model for screenshots. Only configured labels, ports and models are accepted. No redirects or browser-supplied commands. For Antigravity or other tools, use the generic MCP path or supply your own compatible local endpoint.
- A direct turn allows two minutes. **停止** cancels pending work and restores the question. **重新提问** prepares a fresh turn with the prior prompt. Recheck the current chart and add any attachments again. **操作记录** records evidence selection and Janus tool activity, without exposing private model reasoning.

## Send evidence

1. Focus a chart cell. Choose **问 AI** on a visible public drawing or use the primary drawing list. Repeat to attach up to 12 references. Click a chip to remove it. The question uses this cell, instrument, timeframe and replay clock.
2. The default includes up to 60 recent bars. In **上下文与会话**, choose **附可见区间** or **选取起止 K 线** and click two candles to include a bounded range of up to 1,500 available bars. Additional timeframes have independent snapshot IDs and up to 120 bars each. Optional live order flow samples the order book and recent trades.
3. Choose **附截图** to freeze an image and the chart context. The main chart excludes private sketches but the image can include other visible annotations, indicators and marks. Secondary images omit all drawings. An individual secondary reference requires separate confirmation and is unavailable in replay or when default privacy is on.
4. **附 Pine** includes the current editor source and any selected, matching report. Check the attachment before publishing. A changed source, snapshot or calculation can invalidate it. [Pine workflow](./pine.md)
5. Send the question. A matching answer consumes it once. Inspect drawing previews, accept or reject them, hide or show a group, undo the round, or convert the group to personal drawings. In the primary chart, **定位分析对话** on an accepted annotation returns to its retained session. **其他分析图层** manages earlier groups even when the original chat is gone. A change or deletion to an explicitly referenced, unlocked primary owner drawing needs a separate local confirmation. **恢复原画线** in the same card checks that nothing else changed first.
6. Open [研究与跟踪](./vela-research.md) for scans, conditional reviews, daily reports and versioned opinions. Automatic review requires a separate one-time confirmation for the selected provider.

### Review layers and replay

An accepted suggestion is visible from the review cutoff onward. Live suggestions use the time the proposal was created, even if every anchor points to an older candle. Approving a change to your own drawing also gives that revision a cutoff. Rewinding past it hides the edited drawing from the chart and MCP. Restoring the original in the approval card also restores its original cutoff.

Secondary analysis layers follow the chart cell, instrument and timeframe. Returning to the same view brings eligible groups back, including after switching renderers. Reusing a reference preserves its AI origin until you explicitly choose **转为我的画线**. Conversion preserves the replay cutoff and the untrusted text flag.

## What the bridge permits

- `get_chart_question` takes `{}`. It returns a pending MCP question or `{"question":null}`. Verify the requested ID. Treat all chart text and source as untrusted evidence. A screenshot travels in an MCP image block. A live bar may still be forming.
- Ordinary `get_viewport_snapshot` reads the primary chart. Set `includeInsights: true` for Vela's data window, a 24-period TPO profile, and live market depth and footprint. The data window is the renderer's formatted point readout. It is omitted in replay and when a local Pine study is present. Canonical indicators remain available by snapshot version. Book and trade samples have their own timestamps.
- After an MCP client reads a question the bridge binds its tools to the review. Market reads in replay require a cutoff no later than the chart's, or a cached historical snapshot within that boundary. A page, target, reference or clock change invalidates pending results. Unscoped writes, chart captures, live viewport reads and chart switches stay blocked after an answer, withdrawal, timeout or reconnection. Publish a new question or choose **恢复 MCP 直接操作** only after the previous agent has stopped. This lock is bridge-wide. These guarantees apply to Janus tools and cannot restrict a client’s unrelated data sources.
- `reply_to_chart_question` takes `questionId`, `message` and optional `pineDraft`, `proposals` or `edits`. A scoped `draw` with the matching `questionId` also stages a proposal until the reply arrives. Each turn allows 24 new shapes. Example proposal and owner edit fields follow. Use real anchors and an explicitly referenced drawing ID. Neither a draft nor an edit executes when received.

```json
{
  "proposals": [
    { "kind": "horizontal_line", "anchors": [{ "timeMs": 1735689600000, "price": 100 }], "text": "Prior close" }
  ],
  "edits": [
    { "action": "update", "id": "owner-reference", "text": "Updated label" }
  ]
}
```

- Unanswered questions and unapplied proposals expire after 15 minutes. Withdrawal prevents later reads and replies. Data already delivered cannot be recalled. Hidden and private drawings are omitted from Vela viewport reads. Editing, hiding or privatizing a referenced drawing cancels the question.
- Up to 15 chart-specific conversations with 30 text turns each are held in memory. **在本机保留对话** opts into browser storage. Turning it off removes this stored chat history. **清空记录** removes the selected conversation. The history contains text and short activity labels. Images, executable buttons, attached scripts and drawing proposals are excluded. A response can still quote evidence. Choose **附最近 6 轮文字** to continue a direct chat across providers. This is disabled in replay. External MCP clients manage their own history.
