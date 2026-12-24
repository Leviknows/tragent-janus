import { z } from 'zod';
import { DrawingIRSchema, filterDrawingsForReplay } from './drawing.js';
import { BarSchema, MarketRefSchema, SnapshotVersionSchema, TimeframeSchema } from './market.js';

const text = (limit: number) => z.string().trim().min(1).max(limit);
const questionId = z.uuid();

// A turn is published explicitly. A draft or an instruction to run code is not a bridge message.
export const ChartQuestionSchema = z.strictObject({
  questionId,
  prompt: text(4000),
  market: MarketRefSchema,
  timeframe: TimeframeSchema,
  snapshotVersion: SnapshotVersionSchema,
  asOfMs: z.number().int().nonnegative().nullable(),
  visibleFromMs: z.number().finite(),
  visibleToMs: z.number().finite(),
  recentBars: z.array(BarSchema).max(60),
  reference: DrawingIRSchema.optional(),
  screenshot: z.string().max(4_000_000).regex(/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/).optional(),
  pine: z.strictObject({ source: z.string().min(1).max(32000), result: z.string().max(2000).optional() }).optional(),
}).refine(({ reference, asOfMs, recentBars }) =>
  (!reference || (!reference.meta.private && reference.visible && filterDrawingsForReplay([reference], asOfMs).length === 1))
  && (asOfMs === null || recentBars.every(bar => bar.closed && bar.closeMs <= asOfMs)),
  'Only shared references and bars inside the replay cutoff are allowed');
export type ChartQuestion = z.infer<typeof ChartQuestionSchema>;
export const ChartQuestionResultSchema = z.strictObject({ question: ChartQuestionSchema.nullable() });
export const ChartReplySchema = z.strictObject({
  questionId, message: text(12000), pineDraft: z.string().min(1).max(32000).optional(),
});
export type ChartReply = z.infer<typeof ChartReplySchema>;
export const ChartReplyAckSchema = z.strictObject({ questionId, delivered: z.literal(true) });
