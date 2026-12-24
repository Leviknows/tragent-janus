import { randomUUID } from 'node:crypto';
import {
  ChartQuestionResultSchema, ChartReplySchema, ChartReplyAckSchema, TurnStateSchema, ProposalSchema, type ChartQuestion,
  BridgeCommandResultSchema,
  CanonicalIndicatorRequestSchema,
  CaptureChartRequestSchema,
  CaptureChartResponseSchema,
  DrawingIRSchema,
  DrawRequestSchema,
  ExitReplayRequestSchema,
  GetViewportSnapshotRequestSchema,
  JanusServiceError,
  RemoveDrawingRequestSchema,
  ReplayCommandResponseSchema,
  ReplayToRequestSchema,
  SetMarketRequestSchema,
  SetMarketResponseSchema,
  SetMarksRequestSchema,
  UpdateDrawingRequestSchema,
  ViewportSnapshotResponseSchema,
  filterDrawingsForAgent,
  filterDrawingsForReplay,
  type BridgeCommandName,
  type BridgeServerCommand,
  type DrawingIR,
  type ExitReplayRequest,
  type GetViewportSnapshotRequest,
  type JanusErrorCode,
  type MarketCoreService,
  type ReplayState,
  type SetMarketRequest,
  type SnapshotVersion,
  type WorkbenchController,
} from '@tragent-janus/protocol';
import { z } from 'zod';

export interface WorkbenchHubOptions {
  marketCore: MarketCoreService;
  commandTimeoutMs?: number;
  now?: () => number;
}

export interface WorkbenchHub extends WorkbenchController {
  attachClient(clientId: string, send: (msg: string) => void, capabilities?: readonly string[]): void;
  detachClient(clientId: string): void;
  handleCommandResult(raw: unknown): boolean;
  reviewLocked(): boolean;
  releaseReview(): void;
}

interface WorkbenchClient {
  clientId: string;
  send: (msg: string) => void;
  capabilities: readonly string[];
  state?: ChartState;
}

interface ChartState extends Required<SetMarketRequest> {
  replay: ReplayState;
  snapshotVersion: SnapshotVersion;
}

interface PendingCommand {
  resolve: (result: unknown) => void;
  reject: (error: JanusServiceError) => void;
  timer: NodeJS.Timeout;
}

const statusForCode: Record<JanusErrorCode, number> = {
  INVALID_PARAMS: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN_ORIGIN: 403,
  PRIVACY_VIOLATION: 403,
  NOT_FOUND: 404,
  SNAPSHOT_NOT_FOUND: 404,
  RATE_LIMITED: 429,
  NOT_IMPLEMENTED_YET: 501,
  UPSTREAM_ERROR: 502,
  WORKBENCH_DISCONNECTED: 503,
};

const UpdateResultSchema = z.object({ id: DrawingIRSchema.shape.id, drawing: DrawingIRSchema });
const RemoveResultSchema = z.object({ id: DrawingIRSchema.shape.id, removed: z.boolean() });
const MarksResultSchema = z.object({
  priceLineCount: z.number().int().nonnegative(),
  markCount: z.number().int().nonnegative(),
});

function assertPublicDrawing(drawing: DrawingIR) {
  if (drawing.meta.private) {
    throw new JanusServiceError('PRIVACY_VIOLATION', 'Private drawings are owner-only', 403);
  }
}

export function workbenchDisconnected() {
  return new JanusServiceError(
    'WORKBENCH_DISCONNECTED', 'No workbench client is connected to the loopback bridge', 503,
  );
}

export function createWorkbenchHub({
  marketCore, commandTimeoutMs = 10_000, now = Date.now,
}: WorkbenchHubOptions): WorkbenchHub {
  let client: WorkbenchClient | undefined;
  const pending = new Map<string, PendingCommand>();
  // An MCP request has no implicit conversation ID. A client that fetched a
  // review must not silently revert to legacy writes after withdrawal/reconnect.
  type ReviewIdentity = Pick<ChartQuestion, 'questionId'|'expiresAt'|'asOfMs'|'target'|'snapshotVersion'>;
  let binding: { client: WorkbenchClient; question: ReviewIdentity; answered: boolean } | undefined;
  function blocked(): never {
    throw new JanusServiceError('PRIVACY_VIOLATION', 'Review target changed, expired or requires owner approval', 403);
  }
  const guarded = (c: WorkbenchClient) => c.capabilities.includes('review_guard');
  function checkBinding(target: WorkbenchClient, id: string) {
    if (!binding || binding.client !== target || binding.answered || binding.question.questionId !== id ||
        (binding.question.expiresAt ?? 0) <= now()) blocked();
    return binding;
  }
  async function readScope(target: WorkbenchClient, completed?: string) {
    const state = TurnStateSchema.parse(await dispatch(target, 'get_review_state', completed && binding ?
      { completed, questionId: binding.question.questionId } : {}));
    if (client !== target) blocked();
    if (binding) {
      const { question } = checkBinding(target, state.questionId ?? '');
      if (state.target !== question.target || state.asOfMs !== question.asOfMs ||
          state.snapshotVersion !== question.snapshotVersion || state.expiresAt !== question.expiresAt) blocked();
    }
    return state;
  }

  async function guardRead(input: unknown, method: string) {
    const target = client;
    if (binding && binding.client !== target) blocked();
    if (!target || !guarded(target)) return async () => {};
    const before = await readScope(target);
    const cutoff = before.asOfMs;
    if (cutoff !== null) {
      const req = z.object({ snapshotVersion: z.string().optional(), asOfMs: z.number().optional() }).parse(input);
      if (!['get_snapshot', 'get_bars', 'get_indicators', 'get_market_analysis', 'inspect_as_of'].includes(method)) blocked();
      if (req.snapshotVersion && ['get_snapshot', 'get_indicators', 'get_market_analysis'].includes(method)) {
        const cached = await marketCore.getSnapshot(req.snapshotVersion);
        if (!cached || cached.meta.asOfMs === null || cached.meta.asOfMs > cutoff ||
            cached.bars.some(b => !b.closed || b.closeMs > cutoff)) blocked();
      } else if (req.asOfMs === undefined || req.asOfMs > cutoff) blocked();
    }
    return async () => {
      const after = await readScope(target, method);
      if (before.target !== after.target || before.asOfMs !== after.asOfMs ||
          before.questionId !== after.questionId) blocked();
    };
  }

  function connectedClient() {
    if (!client) throw workbenchDisconnected();
    return client;
  }

  function collaborationClient() {
    const target = connectedClient();
    if (!target.capabilities.includes('chart_questions')) {
      throw new JanusServiceError('NOT_IMPLEMENTED_YET', 'This workbench does not support chart questions', 501);
    }
    return target;
  }

  function disconnect() {
    client = undefined;
    for (const { timer, reject } of pending.values()) {
      clearTimeout(timer);
      reject(workbenchDisconnected());
    }
    pending.clear();
  }

  function dispatch(target: WorkbenchClient, command: BridgeCommandName, payload: unknown) {
    // A reconnect during a market fetch must never redirect a write to a new chart.
    if (target !== client) throw workbenchDisconnected();
    if (binding && ['apply_market_snapshot', 'draw', 'update_drawing', 'remove_drawing', 'set_marks',
        'capture_chart', 'get_viewport_snapshot'].includes(command)) blocked();
    const commandId = randomUUID();
    const text = JSON.stringify({ type: 'command', commandId, command, payload } satisfies BridgeServerCommand);
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(commandId);
        reject(new JanusServiceError('UPSTREAM_ERROR', `Workbench command ${command} timed out`, 504));
      }, commandTimeoutMs);
      pending.set(commandId, { resolve, reject, timer });
      try {
        target.send(text);
      } catch {
        if (target === client) disconnect();
      }
    });
  }

  async function loadLive({ market, timeframe, limit, indicators }: Required<SetMarketRequest>) {
    const snapshot = await marketCore.getBars({
      market, timeframe, limit, asOfMs: null, includeUnclosed: true,
    });
    const series = indicators.length
      ? (await marketCore.getIndicators({ snapshotVersion: snapshot.meta.snapshotVersion, indicators })).series
      : [];
    return { snapshot, indicators: series };
  }

  async function applySnapshot(
    target: WorkbenchClient, settings: Required<SetMarketRequest>, asOfMs: number | null,
  ) {
    if (binding) blocked();
    const { snapshot, indicators } = asOfMs === null
      ? await loadLive(settings)
      : await marketCore.inspectAsOf({ ...settings, asOfMs });
    const { snapshotVersion, market, timeframe, barCount } = snapshot.meta;
    const replay = { active: asOfMs !== null, asOfMs, playing: false, speed: 1, snapshotVersion };
    await dispatch(target, 'apply_market_snapshot', { snapshot, indicators, replay });
    target.state = { ...settings, market, timeframe, snapshotVersion, replay };
    return { snapshotVersion, market, timeframe, barCount, replay };
  }

  async function getViewportSnapshot(input: GetViewportSnapshotRequest) {
    const target = connectedClient();
    const req = GetViewportSnapshotRequestSchema.parse(input);
    const response = ViewportSnapshotResponseSchema.parse(await dispatch(target, 'get_viewport_snapshot', req));
    const { viewport } = response;
    const { market, timeframe, replay, snapshotVersion } = viewport;
    viewport.drawings = filterDrawingsForReplay(filterDrawingsForAgent(viewport.drawings), replay.asOfMs);
    if (guarded(target)) viewport.drawings = viewport.drawings.filter(d => d.visible);
    if (!req.includeInsights) delete response.insights;
    if (req.includeBars) {
      const cached = await marketCore.getSnapshot(snapshotVersion);
      if (cached) response.bars = cached.bars;
      const cutoff = replay.asOfMs;
      if (cutoff !== null && response.bars?.some(bar => !bar.closed || bar.closeMs > cutoff)) {
        throw new JanusServiceError('UPSTREAM_ERROR', 'Viewport bars violate the replay cutoff', 502);
      }
    } else {
      delete response.bars;
    }
    // A short historical window can contain fewer bars than the requested limit.
    const limit = target.state?.snapshotVersion === snapshotVersion
      ? target.state.limit
      : Math.min(response.bars?.length || 200, 1500);
    const indicators = viewport.indicators
      .filter(({ spec }) => spec.source === 'canonical')
      .map(({ spec }) => CanonicalIndicatorRequestSchema.parse(spec));
    target.state = { market, timeframe, limit, indicators, replay, snapshotVersion };
    return response;
  }

  async function changeReplay(target: WorkbenchClient, req: ExitReplayRequest, asOfMs: number | null) {
    if (!target.state) await getViewportSnapshot({ includeBars: false });
    const state = target.state;
    if (!state) throw new JanusServiceError('NOT_FOUND', 'No active market on the workbench', 404);
    const settings = {
      market: state.market,
      timeframe: state.timeframe,
      limit: req.limit ?? state.limit,
      indicators: req.indicators ?? state.indicators,
    };
    return ReplayCommandResponseSchema.parse(await applySnapshot(target, settings, asOfMs));
  }

  return {
    isConnected: () => client !== undefined,
    guardRead,
    reviewLocked: () => !!binding,
    releaseReview() { binding = undefined; },

    attachClient(clientId, send, capabilities = []) {
      if (client) disconnect();
      client = { clientId, send, capabilities };
    },

    detachClient(clientId) {
      if (client?.clientId === clientId) disconnect();
    },

    handleCommandResult(raw) {
      const parsed = BridgeCommandResultSchema.safeParse(raw);
      if (!parsed.success) return false;
      const frame = parsed.data;
      const entry = pending.get(frame.commandId);
      if (!entry) return false;
      pending.delete(frame.commandId);
      clearTimeout(entry.timer);
      if (frame.ok) {
        entry.resolve(frame.result);
      } else {
        const { code, message, details } = frame.error;
        entry.reject(new JanusServiceError(code, message, statusForCode[code], details));
      }
      return true;
    },

    getViewportSnapshot,

    async getChartQuestion() {
      const target = collaborationClient();
      const result = ChartQuestionResultSchema.parse(await dispatch(target, 'get_chart_question', {}));
      if (target !== client) blocked();
      const { question } = result;
      if (question && guarded(target)) {
        if (!question.target || !question.expiresAt || question.expiresAt <= now()) blocked();
        const { questionId, expiresAt, asOfMs, target: key, snapshotVersion } = question;
        binding = { client: target, question: { questionId, expiresAt, asOfMs, target: key, snapshotVersion }, answered: false };
      }
      return result;
    },

    async replyToChartQuestion(input) {
      const req = ChartReplySchema.parse(input);
      const target = collaborationClient();
      const turn = guarded(target) ? checkBinding(target, req.questionId) : undefined;
      const result = ChartReplyAckSchema.parse(await dispatch(target, 'reply_to_chart_question', req));
      if (turn) turn.answered = true;
      if (req.questionId !== result.questionId) throw new JanusServiceError('UPSTREAM_ERROR', 'Mismatched question ID', 502);
      return result;
    },

    async captureChart(input) {
      const target = connectedClient();
      const req = CaptureChartRequestSchema.parse(input);
      return CaptureChartResponseSchema.parse(await dispatch(target, 'capture_chart', req));
    },

    async setMarket(input) {
      const target = connectedClient();
      const req = SetMarketRequestSchema.parse(input);
      const settings = { ...req, indicators: req.indicators ?? [] };
      return SetMarketResponseSchema.parse(await applySnapshot(target, settings, null));
    },

    async replayTo(input) {
      const target = connectedClient();
      const req = ReplayToRequestSchema.parse(input);
      return changeReplay(target, req, req.asOfMs);
    },

    async exitReplay(input) {
      const target = connectedClient();
      return changeReplay(target, ExitReplayRequestSchema.parse(input), null);
    },

    async draw(input) {
      const target = connectedClient();
      const { id, author, style, tag, questionId, ...fields } = DrawRequestSchema.parse(input);
      if (questionId) {
        checkBinding(target, questionId);
        const proposal = ProposalSchema.parse({ kind: fields.kind, anchors: fields.anchors, text: fields.text });
        const staged = DrawingIRSchema.parse(await dispatch(target, 'stage_review_drawing', { questionId, proposal }));
        assertPublicDrawing(staged);
        return staged;
      }
      const timestamp = now();
      const drawing = DrawingIRSchema.parse({
        ...fields,
        id: id ?? randomUUID(),
        style: { color: '#3b82f6', lineWidth: 2, lineStyle: 'solid', ...style },
        meta: {
          author, private: false, untrustedText: true, tag,
          createdAtMs: timestamp, updatedAtMs: timestamp, asOfMs: target.state?.replay.asOfMs ?? null,
        },
      });
      const result = DrawingIRSchema.parse(await dispatch(target, 'draw', drawing));
      assertPublicDrawing(result);
      return result;
    },

    async updateDrawing(input) {
      const target = connectedClient();
      const req = UpdateDrawingRequestSchema.parse(input);
      const { meta } = req.patch;
      if (req.caller !== 'owner' && (meta?.private || meta?.author === 'owner')) {
        throw new JanusServiceError('INVALID_PARAMS', 'Only the owner can set private or owner metadata', 400);
      }
      const result = UpdateResultSchema.parse(await dispatch(target, 'update_drawing', req));
      if (req.caller !== 'owner') assertPublicDrawing(result.drawing);
      return result;
    },

    async removeDrawing(input) {
      const target = connectedClient();
      const req = RemoveDrawingRequestSchema.parse(input);
      return RemoveResultSchema.parse(await dispatch(target, 'remove_drawing', req));
    },

    async setMarks(input) {
      const target = connectedClient();
      const req = SetMarksRequestSchema.parse(input);
      return MarksResultSchema.parse(await dispatch(target, 'set_marks', req));
    },
  };
}
