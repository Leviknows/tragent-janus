import {
  NativeRenderer,
  Vela,
  type BarRange,
  type DataProvider,
  type DrawingsDocument,
  type OHLCV,
} from '@luxalgo/vela';
import { VelaWorkspace, barClose, lastOpenClosedBy, type VelaWorkspaceOptions } from '@luxalgo/vela/workspace';
import { filterDrawingsForReplay, type Bar, type DrawingIR } from '@tragent-janus/protocol';
import { generateJanusBars, toVelaBars } from '../fixtures';
import { clearStage, createBox, waitFrames } from '../utils';

const market = { symbol: 'BINANCE:BTCUSDT', timeframe: '1h' };
type Capture = (name: string) => Promise<void>;

class JanusProvider implements DataProvider {
  readonly bars: Bar[];
  readonly ticker: string;
  readonly calls: Array<BarRange & { returned: number; lastOpenMs: number | null }> = [];
  asOfMs: number | null = null;
  onBar: ((bar: OHLCV) => void) | null = null;

  constructor(readonly symbol: string, seed: number) {
    this.ticker = symbol.split(':')[1]!;
    this.bars = generateJanusBars(symbol, 240, seed, 62_000);
  }

  async listSymbols() {
    return [{ ticker: this.ticker, type: 'crypto' }];
  }

  async getBars(ticker: string, timeframe: string, range: BarRange) {
    const { from = -Infinity, to = Infinity, limit = this.bars.length } = range;
    const served = ticker === this.ticker && timeframe === market.timeframe;
    const eligible = served ? this.bars.filter(
      (b) => b.openMs >= from && b.openMs <= to && (this.asOfMs === null || b.closeMs <= this.asOfMs),
    ) : [];
    const result = eligible.slice(Math.max(0, eligible.length - limit));
    this.calls.push({ ...range, returned: result.length, lastOpenMs: result.at(-1)?.openMs ?? null });
    return toVelaBars(result);
  }

  subscribe(ticker: string, timeframe: string, onBar: (bar: OHLCV) => void) {
    if (ticker === this.ticker && timeframe === market.timeframe) this.onBar = onBar;
    return () => {
      if (this.onBar === onBar) this.onBar = null;
    };
  }
}

function createSources() {
  return {
    binance: new JanusProvider(market.symbol, 2001),
    binance_perp: new JanusProvider('BINANCE_PERP:BTCUSDT', 2002),
    okx: new JanusProvider('OKX:BTC-USDT', 2003),
    okx_perp: new JanusProvider('OKX_PERP:BTC-USDT-SWAP', 2004),
  };
}

function trendLine(id: string, start: Bar, end: Bar): DrawingIR {
  return {
    id, kind: 'trend_line', visible: true, locked: false,
    anchors: [start, end].map((b) => ({ timeMs: b.openMs, price: b.low })),
    style: { color: '#38bdf8', lineWidth: 2, lineStyle: 'solid' },
    meta: {
      author: 'agent', private: false, untrustedText: false,
      createdAtMs: end.closeMs, updatedAtMs: end.closeMs, asOfMs: end.closeMs,
    },
  };
}

function annotations(chart: Vela, bars: readonly Bar[]) {
  const drawings = [trendLine('past', bars[60]!, bars[90]!), trendLine('future', bars[180]!, bars[200]!)];
  const marks = [{ id: 'past', timeMs: bars[90]!.closeMs }, { id: 'future', timeMs: bars[200]!.closeMs }];

  function apply(asOfMs: number | null) {
    // Replacing the document also clears the drawing store's undo history.
    const doc: DrawingsDocument = {
      version: 1,
      drawings: filterDrawingsForReplay(drawings, asOfMs).map((d, zIndex) => ({
        id: d.id, type: 'trendline', paneId: 'price', zIndex, createdAt: d.meta.createdAtMs,
        visible: d.visible, locked: d.locked,
        anchors: d.anchors.map((a) => ({ time: a.timeMs, price: a.price })),
        style: { lineColor: d.style.color, lineWidth: d.style.lineWidth, lineStyle: d.style.lineStyle },
      })),
    };
    chart.drawings.fromJSON(doc);
    chart.marks.set(marks.filter((m) => asOfMs === null || m.timeMs <= asOfMs).map((m) => ({
      id: m.id, time: m.timeMs, glyph: { color: '#38bdf8', letter: m.id === 'past' ? 'P' : 'F' },
    })));
  }

  function inspect(asOfMs: number | null) {
    const actualDrawings = chart.drawings.all();
    const actualMarks = chart.marks.all();
    const cutoff = asOfMs ?? Infinity;
    const futureDrawings = actualDrawings.filter((d) =>
      d.anchors.some((a) => a.time > cutoff) ||
      (drawings.find((ir) => ir.id === d.id)?.meta.asOfMs ?? 0) > cutoff,
    ).length;
    const futureMarks = actualMarks.filter((m) => m.time > cutoff).length;
    const drawingIds = actualDrawings.map((d) => d.id);
    const markIds = actualMarks.map((m) => m.id);
    const expected = asOfMs === null ? ['past', 'future'] : ['past'];
    const matches = (ids: string[]) => ids.length === expected.length && expected.every((id) => ids.includes(id));
    return {
      drawingIds, markIds, futureDrawings, futureMarks,
      passed: matches(drawingIds) && matches(markIds) && !futureDrawings && !futureMarks,
    };
  }

  return { apply, inspect };
}

function statusline(ws: VelaWorkspace) {
  const line = ws.active.host.querySelector<HTMLElement>('.vela-statusline');
  const symbol = line?.querySelector<HTMLElement>('.vela-sl-symbol');
  const meta = line?.querySelector<HTMLElement>('.vela-sl-meta');
  const segments = meta?.textContent?.split('·').map((s) => s.trim()) ?? [];
  return {
    text: line?.innerText.replace(/\s+/g, ' ').trim() ?? '',
    symbolIntact: !!symbol?.getClientRects().length && symbol.textContent === 'BTCUSDT',
    venueIntact: !!meta?.getClientRects().length && segments.includes('BINANCE'),
    timeframeIntact: !!meta?.getClientRects().length && segments.includes(market.timeframe),
  };
}

function sameBar(a: OHLCV | null | undefined, b: OHLCV | null) {
  return !!a && !!b && a.time === b.time && a.open === b.open && a.high === b.high &&
    a.low === b.low && a.close === b.close && a.volume === b.volume && a.seq === b.seq;
}

async function settle(chart: Vela) {
  await chart.ready();
  await chart.historyComplete();
  await waitFrames(4);
}

async function probeWorkspace(
  stage: HTMLElement,
  options: VelaWorkspaceOptions,
  sources: ReturnType<typeof createSources>,
  midBar150: number,
  onCapture?: Capture,
) {
  // Vela 0.11.5 inspect() counts indicator graphics only. Observe the actual hourly
  // series at the native renderer boundary, independently of the provider and input data.
  const rendered = new Map<number, OHLCV>();
  class ProbeRenderer extends NativeRenderer {
    override setBars(...args: Parameters<NativeRenderer['setBars']>) {
      super.setBars(...args);
      rendered.clear();
      for (const bar of args[0]) rendered.set(bar.time, bar);
    }
    override updateBar(bar: OHLCV) {
      super.updateBar(bar);
      rendered.set(bar.time, bar);
    }
  }

  const ws = new VelaWorkspace(createBox(stage), { ...options, layout: false, renderer: ProbeRenderer });
  try {
    const { chart } = ws;
    const { binance } = sources;
    const { bars } = binance;
    const expectedBars = toVelaBars(bars);
    const overlays = annotations(chart, bars);
    await settle(chart);
    await chart.data.ready();
    const routes = Object.entries(sources).map(([name, source]) => {
      const resolved = chart.data.resolve(source.symbol);
      return {
        symbol: source.symbol, resolved,
        passed: resolved?.provider === name && resolved.ticker === source.ticker &&
          chart.data.providerInstance(name) === source,
      };
    });

    function inspectBars(asOfMs: number | null) {
      const rows = [...rendered.values()];
      const last = rows.at(-1);
      const lastBarTime = last?.time ?? null;
      const lastBarCloseMs = last ? barClose(last.time, market.timeframe) : null;
      const replayBounds = chart.replay.bounds;
      const futureBarCount = asOfMs === null ? 0 :
        rows.filter((b) => barClose(b.time, market.timeframe) > asOfMs).length;
      return {
        barCount: rows.length, lastBarTime, lastBarCloseMs, lastBar: last ? { ...last } : null,
        lastBarClosed: lastBarCloseMs !== null && (asOfMs === null || lastBarCloseMs <= asOfMs),
        futureBarCount, hasFutureBarInInspect: futureBarCount > 0, replayBounds,
        boundsMatch: replayBounds?.first === rows[0]?.time && replayBounds?.last === lastBarTime,
      };
    }

    function snapshot(asOfMs: number | null, expectedCount: number, offline: boolean) {
      const state = inspectBars(asOfMs);
      const actual = chart.market;
      const line = statusline(ws);
      const loaded = overlays.inspect(asOfMs);
      const expectedLast = bars[expectedCount - 1]!;
      const barsMatch = state.barCount === expectedCount && state.lastBarTime === expectedLast.openMs &&
        state.lastBarCloseMs === expectedLast.closeMs && state.lastBarClosed && !state.hasFutureBarInInspect &&
        state.boundsMatch && expectedBars.slice(0, expectedCount).every((b) => sameBar(rendered.get(b.time), b));
      const subscribed = binance.onBar !== null;
      const marketMatches = actual.symbol === market.symbol && actual.timeframe === market.timeframe &&
        actual.offline === offline && subscribed === !offline;
      return {
        asOfMs, market: actual, subscribed, statusline: line, ...state, annotations: loaded, barsMatch, marketMatches,
        passed: barsMatch && marketMatches && loaded.passed &&
          line.symbolIntact && line.venueIntact && line.timeframeIntact,
      };
    }

    overlays.apply(null);
    await waitFrames(4);
    const initial = {
      ...snapshot(null, 240, false),
      inspectKeys: Object.keys(chart.inspect()), barSource: 'NativeRenderer.setBars/updateBar',
      providerCalls: binance.calls.slice(),
    };
    await onCapture?.('gate2-live.png');

    async function probeCutoff() {
      const before = inspectBars(null);
      const callIndex = binance.calls.length;
      binance.asOfMs = midBar150;
      try {
        await chart.setMarket({ ...market, force: true });
        await settle(chart);
        const after = inspectBars(midBar150);
        return {
          requestedBars: chart.market.bars ?? null,
          initialLiveBarCount: before.barCount, initialLastBarTime: before.lastBarTime,
          providerGetBarsCallsAfterCutoff: binance.calls.length - callIndex,
          requests: binance.calls.slice(callIndex),
          barCountAfterProviderCutoff: after.barCount,
          lastBarTimeAfterProviderCutoff: after.lastBarTime,
          futureBarCount: after.futureBarCount,
          replayBounds: after.replayBounds,
          sharedBarStoreLeakedFutureBars: after.lastBarTime !== null && after.lastBarTime > bars[149]!.openMs,
        };
      } finally {
        binance.asOfMs = null;
      }
    }

    const defaultDepth = await probeCutoff();
    // A request deeper than the cache can bypass the cached tail entirely. Repeat
    // with the exact fixture depth so the cache can satisfy all but the forming bar.
    await chart.setMarket({ ...market, bars: bars.length, force: true });
    await settle(chart);
    const fixtureDepth = await probeCutoff();
    await onCapture?.('gate2-provider-cutoff.png');

    async function showData(asOfMs: number | null, expectedCount: number) {
      const closed = asOfMs === null ? bars : bars.filter((b) => b.closeMs <= asOfMs);
      await chart.setMarket({ ...market, data: toVelaBars(closed) });
      overlays.apply(asOfMs);
      await settle(chart);
      return snapshot(asOfMs, expectedCount, true);
    }

    // Keep the callback even after unsubscribe to simulate a late in-flight tick.
    const savedCallback = binance.onBar;
    const replay = await showData(midBar150, 150);
    const tick = { ...expectedBars[239]!, high: 999999, close: 999999 };
    let barEvents = 0;
    const off = chart.on('bar', () => { barEvents++; });
    try {
      savedCallback?.(tick);
      if (binance.onBar && binance.onBar !== savedCallback) binance.onBar(tick);
      await waitFrames(4);
    } finally {
      off();
    }
    const afterTick = inspectBars(midBar150);
    const barCountUnchanged = replay.barCount === afterTick.barCount;
    const lastBarUnchanged = sameBar(replay.lastBar, afterTick.lastBar);
    const liveTick = {
      injected: savedCallback !== null, time: tick.time, close: tick.close,
      subscribedInDataMode: !!binance.onBar, barEvents, afterTick, barCountUnchanged, lastBarUnchanged,
      ignored: !!savedCallback && replay.market.offline && !binance.onBar && barEvents === 0 &&
        barCountUnchanged && lastBarUnchanged && !afterTick.hasFutureBarInInspect && afterTick.boundsMatch,
    };
    await onCapture?.('gate2-replay-150.png');
    const rewind = await showData(bars[120]!.openMs + 1_800_000, 120);
    await onCapture?.('gate2-rewind-120.png');
    const exitWithData = await showData(null, 240);
    await onCapture?.('gate2-exit-data.png');

    async function backToProvider(force: boolean) {
      const callIndex = binance.calls.length;
      await chart.setMarket(force ? { ...market, force: true } : market);
      await settle(chart);
      return {
        ...snapshot(null, 240, false), providerGetBarsCalls: binance.calls.length - callIndex,
        providerBacked: !chart.market.offline && !!binance.onBar,
      };
    }
    const exitWithoutData = await backToProvider(false);
    const forcedProviderExit = exitWithoutData.providerBacked ? null : await backToProvider(true);
    return {
      routing: { routes, passed: routes.every((route) => route.passed) },
      initial,
      cacheLeakProbe: {
        midBar150, expectedBarCount: 150, expectedLastOpenMs: bars[149]!.openMs,
        expectedLastCloseMs: bars[149]!.closeMs, defaultDepth, fixtureDepth,
      },
      mitigation: {
        replay, liveTick, rewind, exitWithData, exitWithoutData, forcedProviderExit,
        passed: replay.passed && liveTick.ignored && rewind.passed && exitWithData.passed &&
          (forcedProviderExit ?? exitWithoutData).passed,
      },
    };
  } finally {
    ws.destroy();
  }
}

async function probeNative(stage: HTMLElement, bars: Bar[], midBar150: number, onCapture?: Capture) {
  const bare = new Vela(createBox(stage), { data: toVelaBars(bars), timeframe: '1h', animations: false });
  try {
    await settle(bare);
    const closedBy = lastOpenClosedBy(midBar150, '1h');
    await bare.replay.start({ from: midBar150 });
    await waitFrames(4);
    const { cursorTime, remaining } = bare.replay.state;
    const bounds = bare.replay.bounds;
    await onCapture?.('gate2-native-replay.png');
    await bare.replay.start({ from: closedBy });
    await waitFrames(4);
    return {
      from: midBar150, lastOpenClosedBy: closedBy, cursorTime, remaining, bounds,
      includesUnclosedMidBar: cursorTime !== null && cursorTime >= bars[150]!.openMs,
      closedByCursorTime: bare.replay.state.cursorTime, closedByRemaining: bare.replay.state.remaining,
      closedByStopsAtLastClosedBar: bare.replay.state.cursorTime === bars[149]!.openMs,
    };
  } finally {
    bare.destroy();
  }
}

async function probeGrid(
  stage: HTMLElement,
  options: VelaWorkspaceOptions,
  lostCount: () => number,
  onCapture?: Capture,
) {
  // layout: false pins a workspace to a single chart and disables setLayout.
  const beforeGrid = lostCount();
  const ws = new VelaWorkspace(createBox(stage), { ...options, layout: '1' });
  try {
    const layouts = [];
    for (const [layout, expected] of [['1', 1], ['2h', 2], ['4', 4]] as const) {
      if (layout !== '1') ws.setLayout(layout);
      await Promise.all(ws.cells().map((cell) => settle(cell.chart)));
      const cells = ws.cells();
      const canvases = [...ws.root.querySelectorAll('canvas')];
      // Inactive layers (e.g. VPVR) intentionally keep a 0x0 backing store.
      // Measure CSS layout and the interactive price canvas separately.
      const zeroSizeCanvases = canvases.filter((c) => !c.width || !c.height).length;
      const zeroLayoutCanvases = canvases.filter((c) => !c.clientWidth || !c.clientHeight).length;
      const readyCells = cells.filter((cell) => {
        const plot = cell.host.querySelector<HTMLCanvasElement>('canvas[role="application"]');
        return !cell.chart.suspended && cell.chart.replay.bounds && plot?.width && plot.height;
      }).length;
      const webglContextLostCount = lostCount() - beforeGrid;
      layouts.push({
        requested: layout, actual: ws.layout.id, liveCellCount: cells.length, readyCells,
        canvasCount: canvases.length, zeroSizeCanvases, zeroLayoutCanvases, webglContextLostCount,
        symbols: cells.map((cell) => cell.chart.market.symbol),
        passed: ws.layout.id === layout && cells.length === expected && readyCells === expected &&
          !zeroLayoutCanvases && !webglContextLostCount,
      });
      await onCapture?.(`gate2-grid-${layout}.png`);
    }
    const webglContextLostCount = lostCount() - beforeGrid;
    const passed = webglContextLostCount === 0 && layouts.every((layout) => layout.passed);
    return { layouts, webglContextLostCount, passed };
  } finally {
    ws.destroy();
  }
}

export async function runGate2Replay(
  stage: HTMLElement,
  onCapture?: (name: string) => Promise<void>,
) {
  clearStage(stage);
  const sources = createSources();
  const entries = Object.entries(sources);
  const options: VelaWorkspaceOptions = {
    ...market, live: true, animations: false, persist: false, locale: 'zh-CN', theme: 'dark',
    providers: Object.fromEntries(entries.map(([name, source]) => [name, () => source])),
  };
  const { bars } = sources.binance;
  const midBar150 = bars[150]!.openMs + 1_800_000;
  let lost = 0;
  const onLost = () => { lost++; };
  stage.addEventListener('webglcontextlost', onLost, true);
  try {
    const result = await probeWorkspace(stage, options, sources, midBar150, onCapture);
    clearStage(stage);
    const nativeReplay = await probeNative(stage, bars, midBar150, onCapture);
    clearStage(stage);
    const cells = Object.fromEntries(entries.map(([name, source]) => [name, { symbol: source.symbol }]));
    const grid = await probeGrid(stage, { ...options, cells }, () => lost, onCapture);
    return { ...result, nativeReplay, grid, webglContextLostCount: lost };
  } finally {
    stage.removeEventListener('webglcontextlost', onLost, true);
    clearStage(stage);
  }
}
