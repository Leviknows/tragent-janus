import { z } from 'zod';
import { DrawingLineStyleSchema } from './drawing.js';

export const PriceLineRoleSchema = z.enum([
  'entry',
  'stop_loss',
  'take_profit',
  'liquidation',
  'reference',
  'custom',
]);
export type PriceLineRole = z.infer<typeof PriceLineRoleSchema>;

export const PriceLineOverlaySchema = z.object({
  id: z.string().min(1).max(128),
  price: z.number().finite(),
  label: z.string().max(120),
  role: PriceLineRoleSchema,
  color: z.string().min(1).optional(),
  lineStyle: DrawingLineStyleSchema.optional(),
  group: z.string().max(64).optional(),
  untrustedText: z.boolean(),
});
export type PriceLineOverlay = z.infer<typeof PriceLineOverlaySchema>;

export const EventMarkKindSchema = z.enum(['signal', 'fill', 'event', 'news', 'custom']);
export type EventMarkKind = z.infer<typeof EventMarkKindSchema>;

export const EventMarkOverlaySchema = z.object({
  id: z.string().min(1).max(128),
  timeMs: z.number().int().nonnegative(),
  price: z.number().finite().optional(),
  label: z.string().max(8),
  title: z.string().max(240),
  group: z.string().min(1).max(64),
  kind: EventMarkKindSchema,
  color: z.string().min(1).optional(),
  untrustedText: z.boolean(),
});
export type EventMarkOverlay = z.infer<typeof EventMarkOverlaySchema>;
