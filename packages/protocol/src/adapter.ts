import { z } from 'zod';
import type { BarSnapshot, MarketRef, Timeframe } from './market.js';
import { MarketRefSchema, SnapshotVersionSchema, TimeframeSchema } from './market.js';
import type { IndicatorSeries, IndicatorSpec } from './indicator.js';
import { IndicatorSeriesSchema } from './indicator.js';
import type { DrawingIR, DrawingPatch } from './drawing.js';
import { DrawingIRSchema } from './drawing.js';
import type { EventMarkOverlay, PriceLineOverlay } from './overlays.js';
import type { ReplayState } from './replay.js';
import { ReplayStateSchema } from './replay.js';

export const RendererModeSchema = z.enum(['canvas', 'webgl', 'auto']);
export type RendererMode = z.infer<typeof RendererModeSchema>;

export const ViewportSnapshotSchema = z.object({
  snapshotVersion: SnapshotVersionSchema,
  market: MarketRefSchema,
  timeframe: TimeframeSchema,
  visibleFromMs: z.number().finite(),
  visibleToMs: z.number().finite(),
  priceMin: z.number().finite(),
  priceMax: z.number().finite(),
  replay: ReplayStateSchema,
  indicators: z.array(IndicatorSeriesSchema),
  drawings: z.array(DrawingIRSchema),
});
export type ViewportSnapshot = z.infer<typeof ViewportSnapshotSchema>;

export interface ExternalPanelSlotSpec {
  id: string;
  label: string;
  element: unknown;
  onShow?: () => void;
  onHide?: () => void;
}

export interface ChartAdapterEvents {
  onDrawingChange?: (drawings: DrawingIR[]) => void;
  onReplayChange?: (state: ReplayState) => void;
  onViewportChange?: (range: { visibleFromMs: number; visibleToMs: number }) => void;
  onMarketChange?: (market: MarketRef, timeframe: Timeframe) => void;
}

/**
 * Engine-agnostic chart adapter contract.
 * Implemented by thin engine packages (e.g. adapter-tradecanvas, future adapter-lwc-v5).
 */
export interface ChartAdapter {
  mount(container: unknown, events?: ChartAdapterEvents): Promise<void>;
  destroy(): void;

  setSnapshot(snapshot: BarSnapshot): void;
  setCanonicalIndicators(series: readonly IndicatorSeries[]): void;
  getActiveIndicators(): IndicatorSpec[];

  getDrawings(): DrawingIR[];
  setDrawings(drawings: readonly DrawingIR[]): void;
  addDrawing(drawing: DrawingIR): string;
  updateDrawing(id: string, patch: DrawingPatch): boolean;
  removeDrawing(id: string): boolean;
  undo(): boolean;
  redo(): boolean;

  setPriceLines(lines: readonly PriceLineOverlay[]): void;
  setMarks(marks: readonly EventMarkOverlay[]): void;

  replayTo(asOfMs: number): void;
  exitReplay(): void;
  getReplayState(): ReplayState;

  getViewportSnapshot(): ViewportSnapshot;
  captureImage(format?: 'png' | 'webp'): Promise<string>;

  mountExternalPanel(spec: ExternalPanelSlotSpec): () => void;
  setRendererMode(mode: RendererMode): Promise<'canvas' | 'webgl'>;
  getRendererMode(): 'canvas' | 'webgl';
}
