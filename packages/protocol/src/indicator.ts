import { z } from 'zod';
import { SnapshotVersionSchema } from './market.js';

export const CanonicalIndicatorKindSchema = z.enum([
  'ema',
  'sma',
  'vegas',
  'rsi',
  'macd',
  'boll',
  'atr',
  'vwap',
]);
export type CanonicalIndicatorKind = z.infer<typeof CanonicalIndicatorKindSchema>;

export const IndicatorSourceSchema = z.enum(['canonical', 'client_visual']);
export type IndicatorSource = z.infer<typeof IndicatorSourceSchema>;

export const IndicatorPaneSchema = z.enum(['overlay', 'panel']);
export type IndicatorPane = z.infer<typeof IndicatorPaneSchema>;

export const IndicatorParamValueSchema = z.union([z.number().finite(), z.string(), z.boolean()]);
export type IndicatorParamValue = z.infer<typeof IndicatorParamValueSchema>;

export const IndicatorSpecSchema = z.object({
  id: z.string().min(1).max(128),
  kind: z.string().min(1).max(64),
  params: z.record(z.string(), IndicatorParamValueSchema),
  source: IndicatorSourceSchema,
  pane: IndicatorPaneSchema,
});
export type IndicatorSpec = z.infer<typeof IndicatorSpecSchema>;

export const IndicatorPointSchema = z.object({
  openMs: z.number().int().nonnegative(),
  values: z.record(z.string(), z.number().finite().nullable()),
});
export type IndicatorPoint = z.infer<typeof IndicatorPointSchema>;

export const IndicatorSeriesSchema = z.object({
  spec: IndicatorSpecSchema,
  snapshotVersion: SnapshotVersionSchema,
  points: z.array(IndicatorPointSchema),
});
export type IndicatorSeries = z.infer<typeof IndicatorSeriesSchema>;
