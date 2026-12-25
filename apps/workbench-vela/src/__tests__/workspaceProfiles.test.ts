import { describe, expect, it } from 'vitest';
import { profileFileSchema, workspaceSchema } from '../localTools';

const market = { venue: 'binance', marketType: 'spot', symbol: 'BTCUSDT' };
const sync = { symbol: false, interval: false, crosshair: true, time: false, drawings: false };
const studies = { name: 'Morning', indicators: [{ kind: 'ema', params: { period: 20 } }], natives: [] };
const cell = { market, timeframe: '1h', style: 'candles', natives: [], comparisons: [] };
const second = { ...cell, style: 'area', timeframe: '15m', comparisons: [{ market, scale: 'new-scale' }] };
const grid = { primary: 1, active: 0, cells: [second, cell, cell] };
const profile = { ...studies, market, timeframe: '1h', layout: 'left-2', sync, theme: 'dark', grid };

describe('Vela portable profiles', () => {
  it('round trips only allowlisted cell settings and template inputs', () => {
    const dirty = { ...profile, areas: ['untrusted'], token: 'secret', script: 'code', asOfMs: 100,
      grid: { ...grid, cells: [{ ...second, drawings: [{}], scripts: [{}] }, cell, cell] } };
    expect(profileFileSchema.parse({ version: 1, kind: 'workspace', preset: dirty }).preset).toEqual(profile);
    expect(profileFileSchema.parse({ version: 1, kind: 'studies', preset: dirty }).preset).toEqual(studies);
    expect(profileFileSchema.safeParse({ version: 2, kind: 'workspace', preset: profile }).success).toBe(false);
  });

  it('round trips the full native grid and style sync without accepting oversized grids', () => {
    const full = { ...profile, layout: '4x4', sync: { ...sync, style: true },
      grid: { ...grid, cells: Array(16).fill(cell) }, preferences: { cells: Array(16).fill({}) } };
    expect(workspaceSchema.parse(full)).toEqual(full);
    expect(workspaceSchema.safeParse({ ...full, layout: '5x4' }).success).toBe(false);
    expect(workspaceSchema.safeParse({ ...full, grid: { ...grid, cells: Array(17).fill(cell) } }).success).toBe(false);
  });

  it('rejects invalid slots, unknown layouts, invalid markets and unsupported scale modes', () => {
    for (const change of [
      { active: 3 }, { primary: -1 }, { primary: 0 }, { cells: [cell] },
      { cells: [cell, cell, { ...cell, market: { ...market, symbol: 'http://localhost' } }] },
      { cells: [cell, cell, { ...cell, comparisons: [{ market, scale: 'invalid' }] }] },
    ]) expect(workspaceSchema.safeParse({ ...profile, grid: { ...grid, ...change } }).success).toBe(false);
    expect(workspaceSchema.safeParse({ ...profile, layout: 'other' }).success).toBe(false);
  });

  it('rejects arbitrary comparison inputs, nested documents and reserved keys', () => {
    for (const native of [
      { type: 'compare', inputs: { symbol: 'arbitrary' } },
      { type: 'rsi', inputs: { settings: {} } },
      { type: 'rsi', inputs: { constructor: 'x' } },
      { type: 'janus.overlay', inputs: {} },
    ]) expect(workspaceSchema.safeParse({ ...profile, natives: [native] }).success).toBe(false);
  });
});

describe('Vela appearance profiles', () => {
  it('preserves cosmetic settings without carrying chart identity, scale mode or private overlays', () => {
    const color = '#089981';
    const gridLine = { visible: true, color };
    const config = {
      layout: { background: '#151619', textColor: '#b2b5be', fontSize: 11 },
      grid: { vertLines: gridLine, horzLines: gridLine },
      candles: {
        upColor: color, downColor: '#f23645', bodyVisible: true, borderVisible: false, wickVisible: true,
        borderUpColor: color, borderDownColor: color, wickUpColor: color, wickDownColor: color,
      },
      priceScale: {
        borderColor: color, labelsVisible: true, currentPriceLine: true, priceLabel: true, countdown: false,
        indicatorValueLabels: true, indicatorNameLabels: false,
      },
    };
    const unsafe = {
      ...config, marks: { groups: { private: true } }, timeframe: '1h', scripts: ['script'],
      priceScale: { ...config.priceScale, mode: 'percent', log: true, invert: true, auto: false },
    };
    const file = { version: 1, kind: 'appearance', preset: { name: 'Chart', theme: 'dark', config: unsafe } };
    expect(profileFileSchema.parse(file).preset).toEqual({ name: 'Chart', theme: 'dark', config });
    unsafe.layout.background = 'url(untrusted)';
    expect(profileFileSchema.safeParse(file).success).toBe(false);
  });
});
