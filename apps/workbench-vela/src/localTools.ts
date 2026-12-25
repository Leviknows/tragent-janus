import { z } from 'zod';
import {
  CanonicalIndicatorRequestSchema, formatMarketId, MarketRefSchema, TimeframeSchema, type MarketQuote,
} from '@tragent-janus/protocol';
import { normalizeVelaTimeframe, toVelaTimeframe, gridCellCount, VELA_LAYOUTS, VELA_THEME_PRESETS } from '@tragent-janus/adapter-vela';
import { appearanceSchema, color } from './appearance';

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
  })).min(1).max(16),
});
const zone = z.string().max(80).refine(value => {
  if (value === 'exchange') return true;
  try { new Intl.DateTimeFormat('en', { timeZone: value }); return true; }
  catch { return false; }
});
const panelId = z.string().regex(/^(?:janus\.[a-z-]+|[a-zA-Z][a-zA-Z0-9-]{0,40})$/)
  .refine(id => !['constructor', 'prototype'].includes(id));
const weights = z.array(z.number().positive().max(100_000)).min(1).max(9);
// Bare numbers denote minutes in Vela. A raw "1m" would select a month.
export const timeframePins = z.array(z.string().max(8).refine(tf => !!normalizeVelaTimeframe(tf))
  .transform(tf => toVelaTimeframe(normalizeVelaTimeframe(tf)!))).max(16).transform(pins => [...new Set(pins)]);
const preset = z.object({ inputs: studyInputs, props: studyInputs.optional() });
const presetName = z.string().trim().min(1).max(80);
const drawingType = inputKey.refine(key => /^[a-z][a-z0-9_-]*$/i.test(key));
// Drawing templates may carry a private annotation in text.value. Export only
// the display fields; never transfer free text, geometry, custom props or scripts.
const drawingLook = z.object({
  style: z.object({
    lineColor: color, lineWidth: z.number().min(0).max(32), lineStyle: z.enum(['solid', 'dashed', 'dotted']),
    fillColor: color, fillOpacity: z.number().min(0).max(1), arrowLeft: z.boolean(), arrowRight: z.boolean(),
    extendLeft: z.boolean(), extendRight: z.boolean(), priceLabels: z.boolean(),
  }).partial().optional(),
  text: z.object({
    color, size: z.enum(['tiny', 'small', 'normal', 'large', 'huge', 'auto']),
    hAlign: z.enum(['left', 'center', 'right']), vAlign: z.enum(['top', 'center', 'bottom']),
    bold: z.boolean(), italic: z.boolean(), place: z.enum(['start', 'middle', 'end']), side: z.enum(['above', 'below']),
  }).partial().optional(),
});
export const nativePresets = z.record(z.string().regex(/^native:(?!compare$)[a-z0-9_-]{1,80}$/i), z.object({
  default: preset.optional(), templates: z.array(preset.extend({ name: presetName })).max(64).optional(),
}));
export const preferencesSchema = z.object({
  timezone: zone.optional(), timeframeFavorites: timeframePins.optional(),
  favorites: z.array(z.string().regex(/^[a-z][a-z0-9_-]{0,48}$/i)).max(128).optional(),
  indicatorPresets: nativePresets.optional(),
  drawingTools: z.object({
    magnet: z.enum(['off', 'weak', 'strong']), stay: z.boolean(),
    defaults: z.record(drawingType, drawingLook).optional(),
    templates: z.record(drawingType, z.array(z.object({ name: presetName, settings: drawingLook })).max(64)).optional(),
  }).optional(),
  panels: z.object({
    open: panelId.optional(), pinned: z.array(panelId).max(32).optional(),
    widths: z.record(panelId, z.number().min(80).max(3000)).optional(),
  }).optional(),
  trackSizes: z.record(z.string().regex(/^(?:[1-9][hv]?|g\dx\d|janus-[a-z]+-[23])$/),
    z.object({ rows: weights.optional(), cols: weights.optional() })).optional(),
  cells: z.array(z.object({
    config: appearanceSchema.shape.config.optional(),
    watermark: z.boolean().optional(), replayWatermark: z.boolean().optional(),
    indicatorTitles: z.boolean().optional(), indicatorValues: z.boolean().optional(),
    statuslineParts: z.object({
      logo: z.boolean(), name: z.boolean(), market: z.boolean(), ohlc: z.boolean(), change: z.boolean(),
    }).partial().optional(),
  })).max(16).optional(),
});
export type WorkspacePreferences = z.infer<typeof preferencesSchema>;

export const workspaceSchema = studyTemplateSchema.extend({
  market: marketSchema, timeframe: TimeframeSchema,
  theme: z.enum(VELA_THEME_PRESETS), layout: z.enum(VELA_LAYOUTS),
  sync: z.object({
    crosshair: z.boolean(), symbol: z.boolean(), interval: z.boolean(), time: z.boolean(), style: z.boolean().optional(), drawings: z.boolean(),
  }),
  grid: gridSchema.optional(), preferences: preferencesSchema.optional(),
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
  memo: z.string().max(120).optional(), private: z.boolean().optional(),
  line: z.object({ slope: z.number().finite(), time: z.number().int().nonnegative() }).optional(),
  market: marketSchema, target: z.number().positive(), direction: z.enum(['up', 'down', 'both']),
  status: z.enum(['active', 'paused', 'fired']), created: z.number().int().nonnegative(),
  triggered: z.object({ price: z.number().positive(), time: z.number().int().nonnegative() }).optional(),
});
export type PriceAlert = z.infer<typeof alertSchema>;
export const alertEventSchema = alertSchema.pick({ market: true, direction: true, source: true, memo: true })
  .extend({ at: z.number().int().nonnegative(), threshold: z.number().positive(), observed: z.number().positive() });
export function alertEvent(alert: PriceAlert) {
  if (!alert.triggered) throw new Error('Expected a trigger');
  return alertEventSchema.parse({
    ...alert, at: alert.triggered.time, threshold: alertTarget(alert, alert.triggered.time),
    observed: alert.triggered.price,
  });
}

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
