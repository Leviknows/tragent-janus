import { InsightSchema, type ChartQuestion, type ChartReply } from './chartQuestion.js';
import { z } from 'zod';
import {
  BarSchema,
  BarSnapshotSchema,
  MarketRefSchema,
  SnapshotVersionSchema,
  TimeframeSchema,
} from './market.js';
import { IndicatorSeriesSchema } from './indicator.js';
import {
  DrawingAnchorSchema,
  DrawingIRSchema,
  DrawingKindSchema,
  DrawingPatchSchema,
  DrawingStyleSchema,
  type DrawingIR,
} from './drawing.js';
import { EventMarkOverlaySchema, PriceLineOverlaySchema } from './overlays.js';
import { ReplayStateSchema } from './replay.js';
import { ViewportSnapshotSchema } from './adapter.js';
import { CanonicalIndicatorRequestSchema, JanusErrorCodeSchema } from './service.js';

export const GetViewportSnapshotRequestSchema = z.object({
  includeBars: z.boolean().default(true),
  includeInsights: z.boolean().optional(),
});
export type GetViewportSnapshotRequest = z.infer<typeof GetViewportSnapshotRequestSchema>;

export const ViewportSnapshotResponseSchema = z.object({
  viewport: ViewportSnapshotSchema,
  insights: InsightSchema.optional(),
  bars: z.array(BarSchema).optional(),
  priceLines: z.array(PriceLineOverlaySchema),
  marks: z.array(EventMarkOverlaySchema),
}).refine(({ viewport, insights }) => {
  const cutoff = viewport.replay.asOfMs;
  return cutoff === null || !insights || (!insights.native && !insights.depth && !insights.footprint &&
    [...insights.tpo?.bars ?? [], ...insights.frames?.flatMap(f => f.bars) ?? []].every(b => b.closed && b.closeMs <= cutoff));
});
export type ViewportSnapshotResponse = z.infer<typeof ViewportSnapshotResponseSchema>;

export const CaptureChartRequestSchema = z.object({
  format: z.enum(['png', 'webp']).default('png'),
  pixelRatio: z.number().min(1).max(3).default(2),
});
export type CaptureChartRequest = z.infer<typeof CaptureChartRequestSchema>;

export const CaptureChartResponseSchema = z.object({
  format: z.enum(['png', 'webp']),
  mimeType: z.enum(['image/png', 'image/webp']),
  dataUrl: z.string().startsWith('data:image/'),
  snapshotVersion: SnapshotVersionSchema,
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});
export type CaptureChartResponse = z.infer<typeof CaptureChartResponseSchema>;

export const SetMarketRequestSchema = z.object({
  market: MarketRefSchema,
  timeframe: TimeframeSchema,
  limit: z.number().int().min(1).max(1500).default(200),
  indicators: z.array(CanonicalIndicatorRequestSchema).optional(),
});
export type SetMarketRequest = z.infer<typeof SetMarketRequestSchema>;

export const SetMarketResponseSchema = z.object({
  snapshotVersion: SnapshotVersionSchema,
  market: MarketRefSchema,
  timeframe: TimeframeSchema,
  barCount: z.number().int().nonnegative(),
});
export type SetMarketResponse = z.infer<typeof SetMarketResponseSchema>;

export const DrawRequestSchema = z.object({
  questionId: z.uuid().optional(),
  id: z.string().min(1).max(128).optional(),
  kind: DrawingKindSchema,
  engineType: z.string().min(1).max(64).optional(),
  anchors: z.array(DrawingAnchorSchema).min(1),
  style: DrawingStyleSchema.partial().optional(),
  text: z.string().max(2000).optional(),
  visible: z.boolean().default(true),
  locked: z.boolean().default(false),
  paneId: z.string().min(1).max(128).optional(),
  options: z.record(z.string(), z.unknown()).optional(),
  author: z.enum(['agent', 'mcp']).default('mcp'),
  tag: z.string().max(64).optional(),
});
export type DrawRequest = z.infer<typeof DrawRequestSchema>;

export const UpdateDrawingRequestSchema = z.object({
  id: z.string().min(1).max(128),
  patch: DrawingPatchSchema,
  caller: z.enum(['owner', 'agent', 'mcp']).default('mcp'),
});
export type UpdateDrawingRequest = z.infer<typeof UpdateDrawingRequestSchema>;

export const RemoveDrawingRequestSchema = z.object({
  id: z.string().min(1).max(128),
  caller: z.enum(['owner', 'agent', 'mcp']).default('mcp'),
});
export type RemoveDrawingRequest = z.infer<typeof RemoveDrawingRequestSchema>;

export const SetMarksRequestSchema = z.object({
  priceLines: z.array(PriceLineOverlaySchema).optional(),
  marks: z.array(EventMarkOverlaySchema).optional(),
  replace: z.boolean().default(true),
});
export type SetMarksRequest = z.infer<typeof SetMarksRequestSchema>;

export const ReplayToRequestSchema = z.object({
  asOfMs: z.number().int().nonnegative(),
  limit: z.number().int().min(1).max(1500).optional(),
  indicators: z.array(CanonicalIndicatorRequestSchema).optional(),
});
export type ReplayToRequest = z.infer<typeof ReplayToRequestSchema>;

export const ExitReplayRequestSchema = z.object({
  limit: z.number().int().min(1).max(1500).optional(),
  indicators: z.array(CanonicalIndicatorRequestSchema).optional(),
});
export type ExitReplayRequest = z.infer<typeof ExitReplayRequestSchema>;

export const ReplayCommandResponseSchema = z.object({
  snapshotVersion: SnapshotVersionSchema,
  replay: ReplayStateSchema,
  barCount: z.number().int().nonnegative(),
});
export type ReplayCommandResponse = z.infer<typeof ReplayCommandResponseSchema>;

export const WorkbenchRegisterParamsSchema = z.object({
  clientId: z.string().min(1).max(128),
  capabilities: z.array(z.string()).default([]),
});
export type WorkbenchRegisterParams = z.infer<typeof WorkbenchRegisterParamsSchema>;

export const ApplyMarketSnapshotPayloadSchema = z.object({
  snapshot: BarSnapshotSchema,
  indicators: z.array(IndicatorSeriesSchema),
  replay: ReplayStateSchema,
});
export type ApplyMarketSnapshotPayload = z.infer<typeof ApplyMarketSnapshotPayloadSchema>;

export const BridgeCommandNameSchema = z.enum([
  'apply_market_snapshot',
  'draw',
  'update_drawing',
  'remove_drawing',
  'set_marks',
  'get_viewport_snapshot',
  'capture_chart',
  'get_review_state',
  'stage_review_drawing',
  'get_chart_question',
  'reply_to_chart_question',
]);
export type BridgeCommandName = z.infer<typeof BridgeCommandNameSchema>;

export const BridgeServerCommandSchema = z.object({
  type: z.literal('command'),
  commandId: z.string().min(1),
  command: BridgeCommandNameSchema,
  payload: z.unknown(),
});
export type BridgeServerCommand = z.infer<typeof BridgeServerCommandSchema>;

export const BridgeCommandResultSchema = z.discriminatedUnion('ok', [
  z.object({
    type: z.literal('command_result'),
    commandId: z.string().min(1),
    ok: z.literal(true),
    result: z.unknown(),
  }),
  z.object({
    type: z.literal('command_result'),
    commandId: z.string().min(1),
    ok: z.literal(false),
    error: z.object({
      code: JanusErrorCodeSchema,
      message: z.string(),
      details: z.record(z.string(), z.unknown()).optional(),
    }),
  }),
]);
export type BridgeCommandResult = z.infer<typeof BridgeCommandResultSchema>;

export interface WorkbenchController {
  isConnected(): boolean;
  guardRead?(params: unknown, method: string): Promise<() => Promise<void>>;
  getChartQuestion(): Promise<{ question: ChartQuestion | null }>;
  replyToChartQuestion(reply: ChartReply): Promise<{ questionId: string; delivered: true }>;
  getViewportSnapshot(req: GetViewportSnapshotRequest): Promise<ViewportSnapshotResponse>;
  captureChart(req: CaptureChartRequest): Promise<CaptureChartResponse>;
  setMarket(req: SetMarketRequest): Promise<SetMarketResponse>;
  draw(req: DrawRequest): Promise<DrawingIR>;
  updateDrawing(req: UpdateDrawingRequest): Promise<{ id: string; drawing: DrawingIR }>;
  removeDrawing(req: RemoveDrawingRequest): Promise<{ id: string; removed: boolean }>;
  setMarks(req: SetMarksRequest): Promise<{ priceLineCount: number; markCount: number }>;
  replayTo(req: ReplayToRequest): Promise<ReplayCommandResponse>;
  exitReplay(req: ExitReplayRequest): Promise<ReplayCommandResponse>;
}

export { DrawingIRSchema };
