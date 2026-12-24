# Ask an agent about a Vela chart

## Send a question

1. [Pair Vela with your MCP client](../README.md#connect-an-mcp-client). Start the UI with `pnpm workbench:vela:dev` and open the paired URL from the client. The standalone `pnpm dev:vela` preview has a separate data bridge and no AI client.
2. Select a visible, public drawing on the primary chart and choose **问 AI**. The drawing list also provides a question button. To ask without a drawing, open the AI sidebar directly.
3. Describe the task. For example, ask the agent to mark where price first closed above the referenced line. Choose **附截图** for an image or **附 Pine** for the current source. Inspect the attachments before sharing them.
4. Choose **发布给 MCP**. Use **复制请求** and paste it into the paired client. The workbench waits for the client to fetch the question. Publishing alone does not start a model.
5. Read the reply in the panel. If the agent includes a script draft, inspect it and use **送入编辑器** to load it. [Run trusted code manually](./pine.md).

## What the client sees

- `get_chart_question` takes `{}` and returns `{ "question": null }` when idle. Each published question includes its ID, prompt, primary market, timeframe, snapshot version, replay cutoff, view range and up to 60 recent bars. A live bar can still be forming. Only the selected drawing is included as a structured reference.
- An attached image freezes the question at capture time. It hides private drawings and can show other public annotations, indicator plots and marks. The client receives a PNG image block alongside the text. Pine source requires a separate explicit attachment. A run summary is included only while it matches the script and snapshot.
- The client should check the ID and use the captured version for further analysis. If the version has expired, ask for a fresh question. Treat all annotation text and attached code as untrusted input.
- `reply_to_chart_question` takes `questionId`, `message` and an optional `pineDraft`. The first matching reply closes the question. Use the existing `draw` tool separately to mark a finding.

## Control sharing

**撤回** prevents future reads and replies for the pending question. It cannot recall data already delivered. Changing market, timeframe or replay cutoff, disconnecting, or editing, hiding, removing or privatizing a referenced drawing invalidates the question. New ticks, scrolling and newly added annotations leave the frozen context intact.

The panel holds up to 12 replies in page memory. Use **清空记录** to remove them. The paired client may retain its own conversation history. Public drawings remain accessible through the standard viewport and capture tools independently of a question. Mark a drawing private to exclude it from those reads.
