import { describe, expect, it, vi } from 'vitest';
import type { VelaAdapter } from '@tragent-janus/adapter-vela';
import type { DrawingIR } from '@tragent-janus/protocol';
import { projectLine } from '../alertSources';
import { indicatorMatch } from '../indicatorDialog';
import { alertEvent, alertSchema, preferencesSchema } from '../localTools';
import { axisPrice, roundToChartPrecision, restorePreferences } from '../workspaceExtras';

describe('portable UI state', () => {
  it('uses observed price decimals when a tick size is unavailable', () => {
    expect(roundToChartPrecision(60290.5987037, [60227.44, 60200])).toBe(60290.6);
    expect(roundToChartPrecision(1.23456e-7, [1.233e-7])).toBe(1.235e-7);
  });
  it('restores known preferences in place and ignores imported chart content', () => {
    const applyState = vi.fn();
    const state = { layout: '1', charts: [{ id: 'live', drawings: { private: true } }] };
    const adapter = {
      getWorkspace: () => ({ getState: () => state, cells: () => [{ id: 'live' }], applyState }),
      getChart: () => ({ drawings: {} }),
    } as unknown as VelaAdapter;
    const preferences = {
      timezone: 'Asia/Shanghai', timeframeFavorites: ['1', '5', '15', '1h', '4h', '1d'],
      panels: { pinned: ['janus.alerts'], widths: { 'janus.alerts': 365 } },
      cells: [{ id: 'other', drawings: ['private'], indicators: ['pine'], watermark: false }],
      trackSizes: { g2x2: { cols: [3, 1] } },
    };
    restorePreferences(adapter, preferences);
    expect(applyState).toHaveBeenCalledWith(expect.objectContaining({
      charts: [{ id: 'live', watermark: false }], panels: preferences.panels, timezone: preferences.timezone,
      trackSizes: preferences.trackSizes, timeframeFavorites: preferences.timeframeFavorites,
    }));
    state.charts[0]!.id = 'replaced';
    restorePreferences(adapter, preferences);
    expect(applyState).toHaveBeenCalledTimes(1);
  });

  it('keeps native presets and drawing styles without private labels or custom properties', () => {
    const dirty = { text: { bold: true, value: 'private' }, props: { value: 50 }, style: { lineWidth: 2 } };
    const prefs = preferencesSchema.parse({
      drawingTools: { magnet: 'weak', stay: false, templates: { line: [{ name: 'A', settings: dirty }] } },
      indicatorPresets: { 'native:rsi': { default: { inputs: { length: 21 } } } },
    });
    expect(prefs.drawingTools?.templates?.line?.[0]?.settings).toEqual({ text: { bold: true }, style: { lineWidth: 2 } });
    expect(prefs.indicatorPresets?.['native:rsi']?.default?.inputs.length).toBe(21);
    expect(preferencesSchema.safeParse({ indicatorPresets: { 'script:secret': {} } }).success).toBe(false);
    expect(preferencesSchema.parse({ timeframeFavorites: ['1m', '1', '5m', '60'] }).timeframeFavorites)
      .toEqual(['1', '5', '1h']);
  });

  it('rejects unknown timeframes, zones, invalid splitter sizes and prototype keys', () => {
    for (const data of [
      { timeframeFavorites: ['bad'] }, { timezone: 'not-a-zone' },
      { trackSizes: { g2x2: { cols: [0, -1] } } }, { panels: { widths: { constructor: 300 } } },
    ]) expect(preferencesSchema.safeParse(data).success).toBe(false);
  });

  it('maps matches back to the original UTF-16 text across separators', () => {
    expect(indicatorMatch('📉 ＭＡ-ＣＤ 12', 'macd')).toEqual([3, 8]);
    expect(indicatorMatch('移动平均线', '平均')).toEqual([2, 4]);
    expect(indicatorMatch('EMA', 'RSI')).toBeUndefined();
  });
});

describe('price actions', () => {
  it('inverts logarithmic and reversed chart axes without reading other panes', () => {
    const log = { min: 1, max: 100, height: 200, priceToY: (p: number) => 200 - Math.log10(p) * 100 };
    expect(axisPrice(log, 100)).toBeCloseTo(10);
    expect(axisPrice({ ...log, priceToY: p => p * 2 }, 124)).toBeCloseTo(62);
    expect(axisPrice(log, 201)).toBeUndefined();
    expect(axisPrice({ ...log, priceToY: () => 0 }, 0)).toBeUndefined();
  });

  it('honors native extents, samples a one-sided tangent and freezes each trigger', () => {
    const drawing = {
      id: 'ray', kind: 'ray', visible: true,
      anchors: [{ price: 100, timeMs: 3000 }, { price: 110, timeMs: 2000 }],
    } as DrawingIR;
    const native = (id: string, t: number) => id === 'ray' && t <= 3000 ? 232 - t / 100 : undefined;
    expect(projectLine(drawing, 3200, native)).toBeUndefined();
    expect(projectLine(drawing, 3200)).toBeUndefined();
    const snapshot = projectLine(drawing, 3000, native);
    expect(snapshot).toEqual({ target: 202, line: { time: 3000, slope: -0.01 } });
    const alert = alertSchema.parse({
      ...snapshot, direction: 'up', market: { venue: 'binance', symbol: 'BTCUSDT', marketType: 'spot' },
      status: 'fired', triggered: { time: 4000, price: 193 }, created: 3000,
    });
    const record = alertEvent(alert);
    delete alert.triggered;
    alert.status = 'active';
    expect(record).toMatchObject({ at: 4000, threshold: 192, observed: 193 });
    expect(record).not.toHaveProperty('line');
  });
});
