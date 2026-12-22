import { z } from 'zod';
import { MarketRefSchema, TimeframeSchema } from './market.js';

export const DrawingAuthorSchema = z.enum(['owner', 'agent', 'mcp']);
export type DrawingAuthor = z.infer<typeof DrawingAuthorSchema>;

export const DrawingAnchorSchema = z.object({
  timeMs: z.number().finite(),
  price: z.number().finite(),
});
export type DrawingAnchor = z.infer<typeof DrawingAnchorSchema>;

export const DrawingLineStyleSchema = z.enum(['solid', 'dashed', 'dotted']);
export type DrawingLineStyle = z.infer<typeof DrawingLineStyleSchema>;

export const DrawingStyleSchema = z.object({
  color: z.string().min(1),
  lineWidth: z.number().positive().max(20),
  lineStyle: DrawingLineStyleSchema,
  fillColor: z.string().min(1).optional(),
  fillOpacity: z.number().min(0).max(1).optional(),
  textColor: z.string().min(1).optional(),
  fontSize: z.number().positive().max(72).optional(),
});
export type DrawingStyle = z.infer<typeof DrawingStyleSchema>;

export const DrawingMetaSchema = z.object({
  author: DrawingAuthorSchema,
  private: z.boolean(),
  untrustedText: z.boolean(),
  createdAtMs: z.number().int().nonnegative(),
  updatedAtMs: z.number().int().nonnegative(),
  asOfMs: z.number().int().nonnegative().nullable().optional(),
  tag: z.string().max(64).optional(),
});
export type DrawingMeta = z.infer<typeof DrawingMetaSchema>;

export const DrawingKindSchema = z.enum([
  'trend_line',
  'horizontal_line',
  'horizontal_ray',
  'vertical_line',
  'ray',
  'extended_line',
  'parallel_channel',
  'rectangle',
  'fib_retracement',
  'fib_extension',
  'text',
  'callout',
  'price_range',
  'date_range',
  'risk_reward',
  'custom',
]);
export type DrawingKind = z.infer<typeof DrawingKindSchema>;

export const DrawingIRSchema = z.object({
  id: z.string().min(1).max(128),
  kind: DrawingKindSchema,
  engineType: z.string().min(1).max(64).optional(),
  anchors: z.array(DrawingAnchorSchema).min(1),
  style: DrawingStyleSchema,
  text: z.string().max(2000).optional(),
  visible: z.boolean(),
  locked: z.boolean(),
  paneId: z.string().min(1).max(128).optional(),
  options: z.record(z.string(), z.unknown()).optional(),
  meta: DrawingMetaSchema,
});
export type DrawingIR = z.infer<typeof DrawingIRSchema>;

export const DrawingPatchSchema = z.object({
  anchors: z.array(DrawingAnchorSchema).min(1).optional(),
  style: DrawingStyleSchema.partial().optional(),
  text: z.string().max(2000).optional(),
  visible: z.boolean().optional(),
  locked: z.boolean().optional(),
  options: z.record(z.string(), z.unknown()).optional(),
  meta: DrawingMetaSchema.partial().optional(),
});
export type DrawingPatch = z.infer<typeof DrawingPatchSchema>;

export const DrawingStoreFileSchema = z.object({
  schemaVersion: z.literal(1),
  market: MarketRefSchema,
  timeframe: TimeframeSchema,
  drawings: z.array(DrawingIRSchema),
});
export type DrawingStoreFile = z.infer<typeof DrawingStoreFileSchema>;

/**
 * Anti-lookahead drawing filter for replay mode.
 * When `asOfMs` is set, hides any drawing stamped after `asOfMs` or containing any anchor past `asOfMs`.
 */
export function filterDrawingsForReplay(
  drawings: readonly DrawingIR[],
  asOfMs: number | null,
): DrawingIR[] {
  if (asOfMs === null) return [...drawings];
  return drawings.filter((d) => {
    if (d.meta.asOfMs != null && d.meta.asOfMs > asOfMs) return false;
    return d.anchors.every((a) => a.timeMs <= asOfMs);
  });
}

/**
 * Privacy isolation filter for MCP / agent reads.
 * Excludes owner private sketches (`meta.private === true`).
 */
export function filterDrawingsForAgent(drawings: readonly DrawingIR[]): DrawingIR[] {
  return drawings.filter((d) => !d.meta.private);
}
