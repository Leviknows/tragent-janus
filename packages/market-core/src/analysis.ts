import {
  detectCandlePatterns,
  detectDivergences,
  detectFairValueGaps,
  detectOrderBlocks,
  sessionVolumeProfiles,
} from '@tradecanvas/core';
import {
  GetMarketAnalysisResponseSchema,
  type AnalysisOptions,
  type BarSnapshot,
  type GetMarketAnalysisResponse,
} from '@tragent-janus/protocol';
import { rsi } from './indicators.js';

export function computeMarketAnalysis(
  { meta, bars }: BarSnapshot,
  options: AnalysisOptions,
): GetMarketAnalysisResponse {
  const detectors = new Set(options.detectors);
  const limit = options.maxItemsPerDetector;
  const result: GetMarketAnalysisResponse = { meta };
  const ohlc = bars.map(({ openMs, open, high, low, close, volume }) => ({
    time: openMs, open, high, low, close, volume,
  }));
  const openMs = (index: number) => bars[index]!.openMs;

  if (detectors.has('candle_patterns')) {
    const hits = !bars.length ? [] : detectCandlePatterns(ohlc, {
      from: Math.max(0, ohlc.length - options.patternLookbackBars),
    });
    result.candlePatterns = hits.slice(-limit).map(({ index, pattern }) => ({
      index, openMs: openMs(index), ...pattern,
    }));
  }

  if (detectors.has('fair_value_gaps')) {
    const gaps = !bars.length ? [] : detectFairValueGaps(ohlc, { minPercent: options.fvgMinPercent });
    result.fairValueGaps = gaps.slice(-limit).map((g) => ({
      index: g.index, openMs: openMs(g.index),
      formedIndex: g.formed, formedOpenMs: openMs(g.formed),
      direction: g.direction, top: g.top, bottom: g.bottom,
      filledAtIndex: g.filledAt, filledAtOpenMs: g.filledAt === null ? null : openMs(g.filledAt),
      open: g.filledAt === null,
    }));
  }

  if (detectors.has('order_blocks')) {
    const blocks = !bars.length ? [] : detectOrderBlocks(ohlc, { length: options.orderBlockLength });
    result.orderBlocks = blocks.slice(-limit).map((ob) => ({
      kind: ob.kind, index: ob.index, openMs: openMs(ob.index),
      formedIndex: ob.formed, formedOpenMs: openMs(ob.formed),
      swingIndex: ob.swing, swingOpenMs: openMs(ob.swing),
      top: ob.top, bottom: ob.bottom,
      brokenAtIndex: ob.brokenAt, brokenAtOpenMs: ob.brokenAt === null ? null : openMs(ob.brokenAt),
      active: ob.brokenAt === null,
    }));
  }

  if (detectors.has('divergences')) {
    const divergences = !bars.length ? [] : detectDivergences(
      ohlc, rsi(bars.map((bar) => bar.close), options.divergenceRsiPeriod), {
        left: options.divergenceLeft,
        right: options.divergenceRight,
        hidden: options.includeHiddenDivergences,
      },
    );
    result.divergences = divergences.slice(-limit).map((d) => ({
      kind: d.kind, hidden: d.hidden,
      fromIndex: d.from, fromOpenMs: openMs(d.from),
      toIndex: d.to, toOpenMs: openMs(d.to),
      confirmedIndex: d.confirmed, confirmedOpenMs: openMs(d.confirmed),
      valueFrom: d.valueFrom, valueTo: d.valueTo,
      priceFrom: d.priceFrom, priceTo: d.priceTo,
    }));
  }

  if (detectors.has('session_volume_profiles')) {
    const profiles = !bars.length ? [] : sessionVolumeProfiles(ohlc, {
      rows: options.svpRows, valueArea: options.svpValueArea,
    });
    result.sessionVolumeProfiles = profiles.slice(-limit).map((p) => ({
      startIndex: p.start, endIndex: p.end,
      startOpenMs: openMs(p.start), endOpenMs: openMs(p.end),
      sessionTimeMs: p.time,
      low: p.low, high: p.high, rowHeight: p.rowHeight, totalVolume: p.total,
      poc: p.poc, valueAreaLow: p.valueAreaLow, valueAreaHigh: p.valueAreaHigh,
      valueAreaRows: p.valueAreaRows, rowCount: p.volumes.length,
    }));
  }

  return GetMarketAnalysisResponseSchema.parse(result);
}
