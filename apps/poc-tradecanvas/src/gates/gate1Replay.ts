import { Chart, type IndicatorOutput, type OHLCBar } from '@tradecanvas/chart';
import { filterDrawingsForReplay, type DrawingIR } from '@tragent-janus/protocol';
import { generateBars } from '../fixtures';
import { clearStage, createBox, waitFrames } from '../utils';

export interface IndicatorCheck {
  id: string;
  cutoffIndex: number;
  expectedLength: number;
  actualLength: number;
  futureTimestampCount: number;
  maxAbsDiffVsControl: number | null;
  lastValueAtCutoff: number | null;
  controlLastValue: number | null;
}

function numericValue(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (v && typeof v === 'object') {
    const obj = v as Record<string, unknown>;
    if (typeof obj['value'] === 'number' && Number.isFinite(obj['value'])) return obj['value'];
  }
  return null;
}

function compareIndicator(
  id: string,
  actual: IndicatorOutput | null,
  control: IndicatorOutput | null,
  cutoffTime: number,
  cutoffIndex: number,
): IndicatorCheck {
  const actualSeries = actual?.series ?? [];
  const controlSeries = control?.series ?? [];
  const futureTimestamps = actual
    ? [...actual.values.keys()].filter((t) => t > cutoffTime)
    : [];

  let maxDiff: number | null = null;
  const len = Math.min(actualSeries.length, controlSeries.length);
  for (let i = 0; i < len; i++) {
    const a = numericValue(actualSeries[i]);
    const c = numericValue(controlSeries[i]);
    if (a !== null && c !== null) {
      const d = Math.abs(a - c);
      if (maxDiff === null || d > maxDiff) maxDiff = d;
    }
  }

  return {
    id,
    cutoffIndex,
    expectedLength: cutoffIndex + 1,
    actualLength: actualSeries.length,
    futureTimestampCount: futureTimestamps.length,
    maxAbsDiffVsControl: maxDiff !== null ? Number(maxDiff.toFixed(8)) : null,
    lastValueAtCutoff: numericValue(actualSeries[actualSeries.length - 1]),
    controlLastValue: numericValue(controlSeries[controlSeries.length - 1]),
  };
}

async function computeControl(bars: OHLCBar[], host: HTMLElement) {
  const box = createBox(host, 640, 360);
  const ctrl = new Chart(box, { theme: 'dark', width: 640, height: 360 });
  ctrl.setData(bars);
  const emaId = ctrl.addIndicator('ema', { period: 20 });
  const rsiId = ctrl.addIndicator('rsi', { period: 14 }, 'bottom');
  await waitFrames(4);
  const ema = emaId ? ctrl.getIndicatorOutput(emaId) : null;
  const rsi = rsiId ? ctrl.getIndicatorOutput(rsiId) : null;
  ctrl.destroy();
  box.remove();
  return { ema, rsi };
}

export async function runGate1Replay(stage: HTMLElement) {
  clearStage(stage);
  const bars = generateBars('BTCUSDT', 300, 1001, 60_000);
  const ctrl180 = await computeControl(bars.slice(0, 181), stage);
  const ctrl150 = await computeControl(bars.slice(0, 151), stage);

  const box = createBox(stage, 1100, 620);
  const chart = new Chart(box, { theme: 'dark', width: 1100, height: 620 });
  chart.setData(bars);
  const emaId = chart.addIndicator('ema', { period: 20 });
  const rsiId = chart.addIndicator('rsi', { period: 14 }, 'bottom');
  await waitFrames(3);

  const dPastId = chart.addDrawing({
    type: 'trendLine',
    anchors: [
      { time: bars[100]!.time, price: bars[100]!.low },
      { time: bars[120]!.time, price: bars[120]!.high },
    ],
    name: 'past-owner-line',
    meta: { author: 'owner', private: false, untrustedText: false, asOfMs: bars[120]!.time },
  });
  const dFutureId = chart.addDrawing({
    type: 'trendLine',
    anchors: [
      { time: bars[220]!.time, price: bars[220]!.low },
      { time: bars[250]!.time, price: bars[250]!.high },
    ],
    name: 'future-agent-line',
    meta: { author: 'agent', private: false, untrustedText: true, asOfMs: bars[250]!.time },
  });

  chart.setSignalMarkers([
    {
      id: 'sig-past',
      time: bars[100]!.time,
      price: bars[100]!.low,
      direction: 'long',
      confidence: 0.8,
      source: 'poc',
      label: 'PAST',
    },
    {
      id: 'sig-future',
      time: bars[240]!.time,
      price: bars[240]!.high,
      direction: 'short',
      confidence: 0.7,
      source: 'poc',
      label: 'FUT',
    },
  ]);

  chart.setMarks([
    { id: 'mk-past', time: bars[100]!.time, kind: 'event', label: 'P', title: 'Past mark' },
    { id: 'mk-future', time: bars[240]!.time, kind: 'event', label: 'F', title: 'Future mark' },
  ]);

  const masterDrawings = chart.getDrawings();

  // Enter replay at 260, then rewind to 180 and 150
  chart.replayStart({ startIndex: 260, paused: true, revealMarks: true });
  await waitFrames(3);

  chart.replaySeekToBar(180);
  await waitFrames(4);
  const cutoff180 = bars[180]!.time;
  const data180 = chart.getData();
  const ema180 = compareIndicator('ema(20)', emaId ? chart.getIndicatorOutput(emaId) : null, ctrl180.ema, cutoff180, 180);
  const rsi180 = compareIndicator('rsi(14)', rsiId ? chart.getIndicatorOutput(rsiId) : null, ctrl180.rsi, cutoff180, 180);
  const futureDrawingPresentAt180 = dFutureId ? chart.getDrawings().some((d) => d.id === dFutureId) : false;
  const futureDrawingRectAt180 = dFutureId ? chart.getDrawingRect(dFutureId) : null;
  const visibleMarkersAt180 = chart.getSignalMarkers().map((m) => m.id);
  const visibleMarksAt180 = chart.getMarks().map((m) => m.id);

  chart.replaySeekToBar(150);
  await waitFrames(4);
  const cutoff150 = bars[150]!.time;
  const data150 = chart.getData();
  const ema150 = compareIndicator('ema(20)', emaId ? chart.getIndicatorOutput(emaId) : null, ctrl150.ema, cutoff150, 150);
  const rsi150 = compareIndicator('rsi(14)', rsiId ? chart.getIndicatorOutput(rsiId) : null, ctrl150.rsi, cutoff150, 150);

  // Verify adapter-level mitigation using @tragent-janus/protocol filterDrawingsForReplay
  const irList: DrawingIR[] = masterDrawings.map((d) => ({
    id: d.id,
    kind: 'trend_line',
    anchors: d.anchors.map((a) => ({ timeMs: a.time, price: a.price })),
    style: { color: d.style.color, lineWidth: d.style.lineWidth, lineStyle: d.style.lineStyle },
    visible: d.visible,
    locked: d.locked,
    meta: {
      author: (d.meta?.['author'] as 'owner' | 'agent' | 'mcp') ?? 'owner',
      private: Boolean(d.meta?.['private']),
      untrustedText: Boolean(d.meta?.['untrustedText']),
      createdAtMs: Number(d.meta?.['asOfMs'] ?? bars[0]!.time),
      updatedAtMs: Number(d.meta?.['asOfMs'] ?? bars[0]!.time),
      asOfMs: typeof d.meta?.['asOfMs'] === 'number' ? d.meta['asOfMs'] : null,
    },
  }));
  const keptIds = new Set(filterDrawingsForReplay(irList, cutoff150).map((d) => d.id));
  chart.setDrawings(masterDrawings.filter((d) => keptIds.has(d.id)));
  await waitFrames(2);
  const mitigatedDrawingsAt150 = chart.getDrawings().map((d) => d.id);

  // Stop replay and restore master drawings
  chart.replayStop();
  chart.setDrawings(masterDrawings);
  await waitFrames(2);
  const restoredBarsCount = chart.getData().length;
  const restoredDrawingsCount = chart.getDrawings().length;

  chart.destroy();

  return {
    gate: 'G1_REPLAY_REWIND',
    nativeBarTruncation: {
      at180: { length: data180.length, expected: 181, lastTimeMatches: data180[data180.length - 1]?.time === cutoff180 },
      at150: { length: data150.length, expected: 151, lastTimeMatches: data150[data150.length - 1]?.time === cutoff150 },
    },
    indicatorRewindParity: { at180: [ema180, rsi180], at150: [ema150, rsi150] },
    nativeFutureDrawingLeak: {
      pastId: dPastId,
      futureId: dFutureId,
      futureDrawingPresentInGetDrawingsAt180: futureDrawingPresentAt180,
      futureDrawingHasScreenRectAt180: futureDrawingRectAt180 !== null,
      futureDrawingRectAt180,
    },
    nativeMarksAndSignalsAt180: {
      note: 'getSignalMarkers/getMarks return full store or revealed subset',
      signalMarkerIds: visibleMarkersAt180,
      markIds: visibleMarksAt180,
    },
    adapterMitigationCheck: {
      mitigatedDrawingsAt150,
      hidesFutureDrawing: dFutureId ? !mitigatedDrawingsAt150.includes(dFutureId) : false,
      keepsPastDrawing: dPastId ? mitigatedDrawingsAt150.includes(dPastId) : false,
      restoredBarsCount,
      restoredDrawingsCount,
    },
    indicatorLeakDetected:
      ema180.futureTimestampCount > 0 ||
      rsi180.futureTimestampCount > 0 ||
      ema150.futureTimestampCount > 0 ||
      rsi150.futureTimestampCount > 0 ||
      (ema180.maxAbsDiffVsControl ?? 0) > 1e-6 ||
      (rsi180.maxAbsDiffVsControl ?? 0) > 1e-6 ||
      (ema150.maxAbsDiffVsControl ?? 0) > 1e-6 ||
      (rsi150.maxAbsDiffVsControl ?? 0) > 1e-6,
  };
}
