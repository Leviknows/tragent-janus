import { z } from 'zod';
import {
  CanonicalIndicatorRequestSchema, formatMarketId, MarketRefSchema, TimeframeSchema, type MarketQuote,
} from '@tragent-janus/protocol';
import { gridCellCount, VELA_LAYOUTS, VELA_THEME_PRESETS } from '@tragent-janus/adapter-vela';
import { appearanceSchema } from './appearance';

const marketSchema = MarketRefSchema.extend({ symbol: z.string().regex(/^[A-Z0-9_-]{1,64}$/) });
const inputKey = z.string().regex(/^[\w.-]{1,80}$/).refine(
  key => !['__proto__', 'prototype', 'constructor', 'token', 'script', 'drawings'].includes(key),
);
const studyInputs = z.record(inputKey, z.union([z.string().max(200), z.boolean(), z.number().min(-1e6).max(1e6)]))
  .refine(inputs => Object.keys(inputs).length <= 96);
const natives = z.array(z.object({
  type: z.string().regex(/^[\w-]{1,80}$/).refine(type => type !== 'compare'),
  visible: z.boolean().optional(), inputs: studyInputs,
})).max(64);
export const studyTemplateSchema = z.object({
  name: z.string().trim().min(1).max(36),
  indicators: CanonicalIndicatorRequestSchema.extend({ params: studyInputs.optional() }).array().max(32),
  natives,
});
export type StudyTemplate = z.infer<typeof studyTemplateSchema>;

const gridSchema = z.object({
  primary: z.number().int().nonnegative(), active: z.number().int().nonnegative(),
  cells: z.array(z.object({
    market: marketSchema, timeframe: TimeframeSchema, natives,
    style: z.enum(['candles', 'bars', 'line', 'linemarkers', 'stepline', 'area', 'baseline', 'columns', 'heikinashi']),
    comparisons: z.array(z.object({
      market: marketSchema, scale: z.enum(['same', 'new-pane', 'new-scale']), visible: z.boolean().optional(),
    })).max(12),
  })).min(1).max(9),
});
export const workspaceSchema = studyTemplateSchema.extend({
  market: marketSchema, timeframe: TimeframeSchema,
  theme: z.enum(VELA_THEME_PRESETS), layout: z.enum(VELA_LAYOUTS),
  sync: z.object({
    crosshair: z.boolean(), symbol: z.boolean(), interval: z.boolean(), time: z.boolean(), drawings: z.boolean(),
  }),
  grid: gridSchema.optional(),
}).refine(({ grid, layout, market, timeframe }) => {
  if (!grid) return true; // Saved workspaces from before per-cell settings.
  const primary = grid.cells[grid.primary];
  return grid.cells.length === gridCellCount(layout) && grid.active < grid.cells.length && !!primary &&
    primary.natives.length === 0 && primary.timeframe === timeframe &&
    formatMarketId(primary.market) === formatMarketId(market);
});
export type WorkspacePreset = z.infer<typeof workspaceSchema>;

// Never hand imported state to Vela's full document loader. Project onto a
// small versioned contract before storing, exporting or applying any profile.
export const profileFileSchema = z.discriminatedUnion('kind', [
  z.object({ version: z.literal(1), kind: z.literal('appearance'), preset: appearanceSchema }),
  z.object({ version: z.literal(1), kind: z.literal('workspace'), preset: workspaceSchema }),
  z.object({ version: z.literal(1), kind: z.literal('studies'), preset: studyTemplateSchema }),
]);

export const alertSchema = z.object({
  source: z.enum(['last', 'mid', 'mark']).default('last'),
  memo: z.string().max(120).optional(),
  line: z.object({ slope: z.number().finite(), time: z.number().int().nonnegative() }).optional(),
  market: marketSchema, target: z.number().positive(), direction: z.enum(['up', 'down', 'both']),
  status: z.enum(['active', 'paused', 'fired']), created: z.number().int().nonnegative(),
  triggered: z.object({ price: z.number().positive(), time: z.number().int().nonnegative() }).optional(),
});
export type PriceAlert = z.infer<typeof alertSchema>;

/** Only adjacent, recent samples can establish a crossing. A resume or a gap needs a new baseline. */
export function crossed(alert: PriceAlert, before: MarketQuote | undefined, after: MarketQuote, now: number) {
  if (!before || alert.status !== 'active' || formatMarketId(alert.market) !== after.marketId || before.marketId !== after.marketId ||
      before.timeMs < alert.created || after.timeMs <= before.timeMs || after.timeMs - before.timeMs > 15_000 ||
      after.timeMs > now + 5_000 || now - after.timeMs > 15_000 || before.last <= 0 || after.last <= 0) return false;
  const start = alertTarget(alert, before.timeMs);
  const end = alertTarget(alert, after.timeMs);
  if (!(start > 0 && end > 0 && Number.isFinite(start) && Number.isFinite(end))) return false;
  return (alert.direction !== 'down' && before.last < start && after.last >= end) ||
    (alert.direction !== 'up' && before.last > start && after.last <= end);
}

export function alertTarget({ target, line }: Pick<PriceAlert, 'target' | 'line'>, time: number) {
  return line ? target + (time - line.time) * line.slope : target;
}

export function readList<T>(key: string, schema: z.ZodType<T>, limit: number): T[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    if (Array.isArray(saved)) return saved.slice(0, limit).flatMap(item => {
      const result = schema.safeParse(item);
      return result.success ? [result.data] : [];
    });
  } catch { /* A corrupt document or disabled storage must not break chart startup. */ }
  return [];
}
