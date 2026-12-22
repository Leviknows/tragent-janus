import { z } from 'zod';
import { SnapshotVersionSchema } from './market.js';

export const ReplayStateSchema = z.object({
  active: z.boolean(),
  asOfMs: z.number().int().nonnegative().nullable(),
  playing: z.boolean(),
  speed: z.number().positive().max(100),
  snapshotVersion: SnapshotVersionSchema.nullable(),
});
export type ReplayState = z.infer<typeof ReplayStateSchema>;
