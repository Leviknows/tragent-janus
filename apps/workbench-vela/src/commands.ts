import type { VelaAdapter } from '@tragent-janus/adapter-vela';
import {
  ApplyMarketSnapshotPayloadSchema, CaptureChartRequestSchema, DrawingIRSchema, DrawRequestSchema,
  GetViewportSnapshotRequestSchema, JanusServiceError, RemoveDrawingRequestSchema,
  SetMarksRequestSchema, UpdateDrawingRequestSchema, filterDrawingsForAgent,
  type ApplyMarketSnapshotPayload, type BridgeServerCommand, type CaptureChartResponse,
  type DrawingIR, type DrawRequest, type ViewportSnapshotResponse,
} from '@tragent-janus/protocol';

type OwnerDrawing = Pick<DrawRequest, 'kind' | 'anchors'> &
  Partial<Omit<DrawRequest, 'author'>> & { private?: boolean; meta?: Partial<DrawingIR['meta']> };

function drawing(req: DrawRequest, asOfMs: number | null, ownerPrivate?: boolean): DrawingIR {
  const now = Date.now();
  const { tag, author, ...rest } = req;
  return {
    ...rest, id: req.id ?? crypto.randomUUID(),
    style: { color: '#60a5fa', lineStyle: 'solid', lineWidth: 2, ...req.style },
    meta: {
      author: ownerPrivate === undefined ? author : 'owner',
      private: ownerPrivate ?? false, untrustedText: ownerPrivate === undefined,
      tag, createdAtMs: now, updatedAtMs: now, asOfMs,
    },
  };
}

export function addOwnerDrawing(adapter: VelaAdapter, input: OwnerDrawing): string {
  const req = DrawRequestSchema.parse({ ...input, author: 'mcp', tag: input.tag ?? input.meta?.tag });
  const privateFlag = input.private ?? input.meta?.private ?? adapter.getDefaultOwnerPrivate();
  return adapter.addDrawing(drawing(req, adapter.getReplayState().asOfMs, privateFlag));
}

function denyOwner(): never {
  throw new JanusServiceError('PRIVACY_VIOLATION', 'Owner privileges are local only', 403);
}

function mergeById<T extends { id: string }>(current: T[], incoming: T[], replace: boolean): T[] {
  const items = new Map((replace ? [] : current).map(item => [item.id, item]));
  for (const item of incoming) items.set(item.id, item);
  return [...items.values()];
}

export function createCommandHandler(
  adapter: VelaAdapter,
  apply: (data: ApplyMarketSnapshotPayload) => void,
) {
  return async ({ command, payload }: BridgeServerCommand) => {
    switch (command) {
      case 'apply_market_snapshot': {
        const data = ApplyMarketSnapshotPayloadSchema.parse(payload);
        apply(data);
        const { market, timeframe, snapshotVersion } = data.snapshot.meta;
        return {
          market, timeframe, snapshotVersion,
          replay: adapter.getReplayState(), barCount: adapter.getDisplayedBars().length,
        };
      }
      case 'draw': {
        if (payload && typeof payload === 'object' && 'meta' in payload) {
          const incoming = DrawingIRSchema.parse(payload);
          if (incoming.meta.author === 'owner' || incoming.meta.private || incoming.meta.tag?.startsWith('review:')) denyOwner();
          const item: DrawingIR = {
            ...incoming,
            meta: {
              ...incoming.meta,
              private: false,
              untrustedText: true,
              asOfMs: incoming.meta.asOfMs ?? adapter.getReplayState().asOfMs,
            },
          };
          adapter.addDrawing(item, item.meta.author);
          return item;
        }
        if (payload && typeof payload === 'object' &&
            (('author' in payload && payload.author === 'owner') || ('private' in payload && payload.private))) {
          denyOwner();
        }
        const req = DrawRequestSchema.parse(payload);
        if (req.tag?.startsWith('review:') || req.questionId) denyOwner();
        const item = drawing(req, adapter.getReplayState().asOfMs);
        adapter.addDrawing(item, req.author);
        return item;
      }
      case 'update_drawing': {
        const { id, patch, caller } = UpdateDrawingRequestSchema.parse(payload);
        const original = adapter.getDrawings().find(item => item.id === id);
        if (caller === 'owner' || !original || original.meta.author === 'owner' || original.meta.private ||
            original.locked || original.meta.tag?.startsWith('review:')) denyOwner();
        if (patch.meta) denyOwner();
        if (!adapter.updateDrawingAs(id, patch, caller)) {
          throw new JanusServiceError('NOT_FOUND', 'Drawing not found', 404);
        }
        const item = adapter.getDrawings().find(d => d.id === id);
        if (!item) throw new JanusServiceError('NOT_FOUND', 'Drawing outside replay', 404);
        return { id, drawing: item };
      }
      case 'remove_drawing': {
        const { id, caller } = RemoveDrawingRequestSchema.parse(payload);
        const original = adapter.getDrawings().find(item => item.id === id);
        if (caller === 'owner' || !original || original.meta.author === 'owner' || original.meta.private ||
            original.locked || original.meta.tag?.startsWith('review:')) denyOwner();
        return { id, removed: adapter.removeDrawingAs(id, caller) };
      }
      case 'set_marks': {
        const { priceLines, marks, replace } = SetMarksRequestSchema.parse(payload);
        if (priceLines) adapter.setPriceLines(mergeById(adapter.getPriceLines(), priceLines, replace));
        if (marks) adapter.setMarks(mergeById(adapter.getMarks(), marks, replace));
        return { priceLineCount: adapter.getPriceLines().length, markCount: adapter.getMarks().length };
      }
      case 'get_viewport_snapshot': {
        const { includeBars } = GetViewportSnapshotRequestSchema.parse(payload ?? {});
        const viewport = adapter.getViewportSnapshot();
        return {
          viewport: { ...viewport, drawings: filterDrawingsForAgent(viewport.drawings).filter(d => d.visible) },
          ...(includeBars ? { bars: adapter.getDisplayedBars() } : {}),
          priceLines: adapter.getPriceLines(), marks: adapter.getDisplayedMarks(),
        } satisfies ViewportSnapshotResponse;
      }
      case 'capture_chart': {
        const { format, pixelRatio } = CaptureChartRequestSchema.parse(payload ?? {});
        const snapshotVersion = adapter.getCurrentSnapshot()?.meta.snapshotVersion;
        if (!snapshotVersion) throw new JanusServiceError('SNAPSHOT_NOT_FOUND', 'No active snapshot', 404);
        const mimeType = format === 'webp' ? 'image/webp' : 'image/png';
        const image = new Image();
        const dataUrl = await adapter.captureImage(format, pixelRatio, true).catch(() => {
          throw new JanusServiceError('UPSTREAM_ERROR', 'Chart capture unavailable');
        });
        if (!dataUrl.startsWith(`data:${mimeType};`)) {
          throw new JanusServiceError('UPSTREAM_ERROR', 'Requested image format unavailable');
        }
        image.src = dataUrl;
        await image.decode();
        return {
          format, mimeType, dataUrl, snapshotVersion, width: image.naturalWidth, height: image.naturalHeight,
        } satisfies CaptureChartResponse;
      }
    }
  };
}
