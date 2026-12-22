import {
  GetBarsRequestSchema,
  GetIndicatorsBySnapshotRequestSchema,
  GetIndicatorsRequestSchema,
  InspectAsOfRequestSchema,
  JanusServiceError,
  SnapshotVersionSchema,
  type MarketCoreService,
} from '@tragent-janus/protocol';
import { z } from 'zod';

export const SnapshotRequestSchema = z.object({ snapshotVersion: SnapshotVersionSchema });

// All transports use the same protocol validation, defaults and snapshot lookup.
export async function readMarket(core: MarketCoreService, method: string, params: unknown) {
  switch (method) {
    case 'get_bars':
      return core.getBars(GetBarsRequestSchema.parse(params));
    case 'get_snapshot': {
      const { snapshotVersion } = SnapshotRequestSchema.parse(params);
      const snapshot = await core.getSnapshot(snapshotVersion);
      if (snapshot === null) {
        throw new JanusServiceError('SNAPSHOT_NOT_FOUND', 'Snapshot not found', 404);
      }
      return snapshot;
    }
    case 'get_indicators': {
      // Prevent a malformed snapshotVersion from silently falling through the union to a live query.
      if (params !== null && typeof params === 'object' && 'snapshotVersion' in params) {
        return core.getIndicators(GetIndicatorsBySnapshotRequestSchema.parse(params));
      }
      return core.getIndicators(GetIndicatorsRequestSchema.parse(params));
    }
    case 'inspect_as_of':
      return core.inspectAsOf(InspectAsOfRequestSchema.parse(params));
    default:
      throw new JanusServiceError('INVALID_PARAMS', 'Unknown method', 400);
  }
}
