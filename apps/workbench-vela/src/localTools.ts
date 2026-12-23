import { z } from 'zod';
import {
  CanonicalIndicatorRequestSchema, formatMarketId, MarketRefSchema, TimeframeSchema, type MarketQuote,
} from '@tragent-janus/protocol';
import { VELA_LAYOUTS, VELA_THEME_PRESETS } from '@tragent-janus/adapter-vela';

const marketSchema = MarketRefSchema.extend({ symbol: z.string().regex(/^[A-Z0-9_-]{1,64}$/) });
export const workspaceSchema = z.object({
  name: z.string().trim().min(1).max(36), market: marketSchema, timeframe: TimeframeSchema,
  theme: z.enum(VELA_THEME_PRESETS), layout: z.enum(VELA_LAYOUTS),
  sync: z.object({
    crosshair: z.boolean(), symbol: z.boolean(), interval: z.boolean(), time: z.boolean(), drawings: z.boolean(),
  }),
  indicators: CanonicalIndicatorRequestSchema.array().max(32),
  natives: z.array(z.object({
    type: z.string().regex(/^[\w-]{1,80}$/), visible: z.boolean().optional(),
    inputs: z.record(z.string().max(80), z.union([z.string().max(200), z.boolean(), z.number()])),
  })).max(64),
});
export type WorkspacePreset = z.infer<typeof workspaceSchema>;

export const alertSchema = z.object({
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
  return (alert.direction !== 'down' && before.last < alert.target && after.last >= alert.target) ||
    (alert.direction !== 'up' && before.last > alert.target && after.last <= alert.target);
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
