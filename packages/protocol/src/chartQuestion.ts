import { z } from 'zod';
import { DrawingAnchorSchema, DrawingIRSchema, filterDrawingsForReplay } from './drawing.js';
import { OrderBookSchema, BarSchema, MarketRefSchema, SnapshotVersionSchema, TimeframeSchema } from './market.js';

const text = (limit: number) => z.string().trim().min(1).max(limit);
const questionId = z.uuid();
const timestamp = z.number().int().nonnegative();

export const TurnStateSchema = z.strictObject({
  target: text(384), asOfMs: timestamp.nullable(), questionId: questionId.nullable(),
  snapshotVersion: SnapshotVersionSchema.nullable(), expiresAt: timestamp.nullable(),
});
export type TurnState = z.infer<typeof TurnStateSchema>;

// Proposals contain data only. The page supplies the IDs, provenance and style.
export const ProposalSchema = z.strictObject({
  kind: z.enum(['trend_line', 'horizontal_line', 'vertical_line', 'rectangle', 'text', 'ray']),
  anchors: z.array(DrawingAnchorSchema.extend({ timeMs: timestamp.max(8640000000000000) })).min(1).max(2),
  text: text(400).optional(),
}).refine(d => d.anchors.length === (['trend_line', 'rectangle', 'ray'].includes(d.kind) ? 2 : 1));
export type Proposal = z.infer<typeof ProposalSchema>;

export const EditProposalSchema = z.strictObject({
  id: text(128), action: z.enum(['remove', 'update']),
  anchors: z.array(DrawingAnchorSchema.extend({ timeMs: timestamp.max(8640000000000000) })).min(1).max(16).optional(),
  text: z.string().max(400).optional(),
}).refine(item => item.action === 'update' ? !!item.anchors || item.text !== undefined
  : !item.anchors && item.text === undefined);

const number = z.number().finite();
export const InsightSchema = z.strictObject({
  native: z.object({
    date: z.string(), time: z.string(),
    groups: z.array(z.object({ name: z.string(), rows: z.array(z.object({ label: z.string(), value: z.string() })) })),
  }).refine(item => JSON.stringify(item).length <= 24000).optional(),
  tpo: z.object({
    bars: z.array(BarSchema).max(24), rows: z.array(z.object({
      low: number, high: number, mid: number, periods: z.array(z.number().int()).max(24),
    })).max(20), gaps: number, val: number, vah: number, poc: number,
  }).optional(),
  depth: OrderBookSchema.optional(),
  footprint: z.object({
    receivedAtMs: timestamp, count: z.number().int().min(1).max(50),
    buy: number, sell: number, delta: number, poc: z.string(), peak: number,
    rows: z.array(z.object({ price: z.string(), buy: number, sell: number, delta: number })).max(50),
  }).optional(),
  frames: z.array(z.strictObject({
    timeframe: TimeframeSchema, snapshotVersion: SnapshotVersionSchema,
    bars: z.array(BarSchema).max(120),
  })).max(6).optional(),
});
export type ChartInsights = z.infer<typeof InsightSchema>;

export const ChartQuestionSchema = z.strictObject({
  questionId, prompt: text(4000),
  market: MarketRefSchema, timeframe: TimeframeSchema,
  snapshotVersion: SnapshotVersionSchema, asOfMs: timestamp.nullable(),
  visibleFromMs: z.number().finite(), visibleToMs: z.number().finite(),
  target: text(384).optional(), expiresAt: timestamp.optional(),
  recentBars: z.array(BarSchema).max(60),
  selectedBars: z.array(BarSchema).max(1500).optional(),
  reference: DrawingIRSchema.optional(), references: z.array(DrawingIRSchema).max(12).optional(),
  insights: InsightSchema.optional(),
  screenshot: z.string().max(4_000_000).regex(/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/).optional(),
  pine: z.strictObject({ source: z.string().min(1).max(32000), result: z.string().max(2000).optional(),
    diagnostics: text(4000).optional(), report: text(120000).optional() }).optional(),
}).refine(({ reference, references, asOfMs, recentBars, selectedBars, insights }) =>
  [...(references ?? []), ...(reference ? [reference] : [])].every(d =>
    !d.meta.private && d.visible && filterDrawingsForReplay([d], asOfMs).length === 1)
  && (asOfMs === null || (!insights?.native && !insights?.depth && !insights?.footprint &&
    [...recentBars, ...selectedBars ?? [], ...insights?.tpo?.bars ?? [], ...insights?.frames?.flatMap(f => f.bars) ?? []]
      .every(bar => bar.closed && bar.closeMs <= asOfMs))),
  'Only shared references and bars inside the replay cutoff are allowed');
export type ChartQuestion = z.infer<typeof ChartQuestionSchema>;
export const ChartQuestionResultSchema = z.strictObject({ question: ChartQuestionSchema.nullable() });
export const ChartReplySchema = z.strictObject({
  questionId, message: text(12000), pineDraft: z.string().min(1).max(32000).optional(),
  proposals: z.array(ProposalSchema).max(24).optional(),
  edits: z.array(EditProposalSchema).min(1).max(12).optional(),
});
export type ChartReply = z.infer<typeof ChartReplySchema>;
export const ChartReplyAckSchema = z.strictObject({ questionId, delivered: z.literal(true) });

export const AssistantRequestSchema = z.strictObject({
  provider: text(40), question: ChartQuestionSchema,
  history: z.array(z.strictObject({ prompt: text(4000), answer: text(12000) })).max(6),
});
export type AssistantRequest = z.infer<typeof AssistantRequestSchema>;
export const AssistantEventSchema = z.strictObject({
  type: z.literal('assistant_event'), questionId, kind: z.enum(['delta', 'activity', 'error', 'done']),
  text: z.string().max(64000),
});
export type AssistantEvent = z.infer<typeof AssistantEventSchema>;
