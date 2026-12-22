import {
  NativeRenderer,
  type IndicatorHandle,
  type IndicatorModel,
  type IndicatorRenderHandle,
  type OHLCV,
  type ScenePatch,
  type Vela,
} from '@luxalgo/vela';
import zhHans from '@luxalgo/vela/locales/zh-Hans';
import {
  getNativeIndicator,
  registerLocale,
  registerNativeIndicator,
  registerSidePanel,
  stableSeriesId,
  unregisterNativeIndicator,
  type NativeIndicator,
  type NativeIndicatorContext,
  type NativeIndicatorOutput,
  type ScriptingEngine,
} from '@luxalgo/vela/plugin';
import { VelaWorkspace } from '@luxalgo/vela/workspace';
import type { BarSnapshot, EventMarkOverlay, Gap, IndicatorSeries, PriceLineOverlay } from '@tragent-janus/protocol';
import { buildFallbackCanonicalBundle, toVelaBars, type CanonicalPocBundle } from '../fixtures';
import { clearStage, createBox, waitFrames, waitMs } from '../utils';

const OVERLAY = 'janus.canonical.overlay';
const PANEL = 'janus.canonical.panel';
const PRICE_LINES = 'janus.canonical.pricelines';
const AI_PANEL = 'janus.poc.ai';
const colors: Record<string, Record<string, string>> = {
  ema: { ema: '#fbbf24' },
  sma: { sma: '#60a5fa' },
  vegas: { fast: '#f472b6', mid: '#fb923c', slow: '#e879f9' },
  boll: { upper: '#67e8f9', middle: '#cbd5e1', lower: '#2dd4bf' },
  vwap: { vwap: '#a3e635' },
  rsi: { rsi: '#c4b5fd' },
  macd: { macd: '#38bdf8', signal: '#f59e0b', histogram: '#22c55e' },
  atr: { atr: '#fb7185' },
};

function inGap(time: number, gaps: Gap[]) {
  return gaps.some(({ fromMs, toMs }) => time >= fromMs && time <= toMs);
}

function canonicalOutput(ctx: NativeIndicatorContext, data: IndicatorSeries, gaps: Gap[]): NativeIndicatorOutput {
  const { kind, params } = data.spec;
  const title = `Janus ${kind.toUpperCase()}${params.period ? ' ' + params.period : ''}`;
  const byTime = new Map(data.points.map(p => [p.openMs, p.values]));
  const bars = ctx.bars();
  return {
    title,
    series: Object.entries(colors[kind] ?? {}).map(([column, color], ordinal) => {
      const histogram = kind === 'macd' && column === 'histogram';
      const plot = histogram ? 'histogram' : 'line';
      return {
        id: stableSeriesId({ instanceId: ctx.id, kind: plot, title: column, ordinal }),
        title: column,
        paneId: '',
        kind: plot,
        style: histogram
          ? { color: '#22c55e', width: 1, lineStyle: 'solid', base: 0 }
          : { color, width: 2, lineStyle: 'solid' },
        points: bars.map(({ time }) => {
          const value = inGap(time, gaps) ? null : byTime.get(time)?.[column] ?? null;
          return histogram && value !== null
            ? { time, value, color: value >= 0 ? '#22c55e' : '#ef4444' }
            : { time, value };
        }),
      };
    }),
    priceLines: kind === 'rsi' ? [30, 70].map((price, ordinal) => ({
      id: stableSeriesId({ instanceId: ctx.id, kind: 'hline', title: String(price), ordinal }),
      paneId: '', price, color: '#94a3b8', lineStyle: 'dashed', width: 1,
    })) : [],
  };
}

function priceOutput(ctx: NativeIndicatorContext, lines: PriceLineOverlay[]): NativeIndicatorOutput {
  const time = ctx.bars().at(-1)?.time;
  return {
    priceLines: lines.map(({ id, label, price, color, lineStyle }, ordinal) => ({
      id: stableSeriesId({ instanceId: ctx.id, kind: 'hline', title: id, ordinal }),
      paneId: '', title: label, price, color, lineStyle, width: 1,
    })),
    // Vela paints the horizontal strokes without their titles. Draw text at the same prices.
    labels: time === undefined ? [] : lines.map(({ id, label, price, color }, ordinal) => ({
      id: stableSeriesId({ instanceId: ctx.id, kind: 'label', title: id, ordinal }),
      paneId: '', xloc: 'bar_time', x: time, yloc: 'price', y: price,
      text: label, style: 'label_right', color, textColor: '#0f172a',
      size: 'small', textAlign: 'center', fontFamily: 'default',
    })),
  };
}

// The host owns the data across setMarket. Only the currently started instance owns emit.
interface Controller {
  data: IndicatorSeries | PriceLineOverlay[];
  gaps: Gap[];
  starts: number;
  emit?: () => void;
}
const controllers = new Map<string, Controller>();
const registered = new Set<string>();
let nextRun = 0;

function createNative(): NativeIndicator {
  let slot: Controller | undefined;
  let ctx: NativeIndicatorContext | undefined;
  function emit() {
    if (!ctx || !slot || slot.emit !== emit) return;
    ctx.emit(Array.isArray(slot.data) ? priceOutput(ctx, slot.data) : canonicalOutput(ctx, slot.data, slot.gaps));
  }
  function resume() {
    if (slot) slot.emit = emit;
    emit();
  }
  function suspend() {
    if (slot?.emit === emit) slot.emit = undefined;
  }
  return {
    start(context, inputs) {
      ctx = context;
      slot = controllers.get(String(inputs.slotKey));
      if (!slot) throw new Error('Unknown Janus slot');
      slot.starts++;
      resume();
    },
    onBars: emit,
    onViewport() {},
    setInputs: emit,
    suspend,
    resume,
    stop() {
      suspend();
      ctx = undefined;
      slot = undefined;
    },
  };
}

function registerNatives() {
  for (const type of [OVERLAY, PANEL, PRICE_LINES]) {
    if (getNativeIndicator(type)) continue;
    registerNativeIndicator({
      type,
      title: type === PRICE_LINES ? 'Janus levels' : 'Janus canonical',
      overlay: type !== PANEL,
      paneHint: type === PANEL ? 'new' : 'price',
      multiInstance: type !== PRICE_LINES,
      legend: type !== PRICE_LINES,
      catalog: false,
      waitsForHistory: false,
      // The host passes slotKey privately. It is not an editable indicator setting.
      inputsSchema: () => [],
      defaultInputs: () => ({ slotKey: '' }),
      create: createNative,
    });
    registered.add(type);
  }
}

function ready(handle: IndicatorHandle): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error(`Timed out waiting for ${handle.id}`)), 5000);
    const offReady = handle.on('ready', () => finish());
    const offError = handle.on('error', ({ error }) => finish(error));
    function finish(error?: Error) {
      clearTimeout(timer);
      offReady();
      offError();
      if (error) reject(error);
      else resolve();
    }
  });
}

function registerAiPanel(lines: PriceLineOverlay[]) {
  return registerSidePanel({
    id: AI_PANEL, title: 'Janus AI', icon: 'star', width: 248,
    mount(_ctx, body) {
      const root = document.createElement('div');
      root.id = 'janus-external-panel-mount';
      root.style.cssText = 'padding:16px;line-height:1.6;font-variant-numeric:tabular-nums';
      const market = document.createElement('strong');
      const caption = document.createElement('p');
      caption.textContent = 'Offline snapshot · Host levels';
      caption.style.color = '#94a3b8';
      root.append(market, caption);
      for (const line of lines) {
        const row = document.createElement('div');
        row.style.cssText = 'display:flex;justify-content:space-between;padding:8px 0;border-top:1px solid #334155';
        const label = document.createElement('span');
        label.textContent = line.label;
        label.style.color = line.color ?? 'inherit';
        row.append(label, line.price.toFixed(2));
        root.append(row);
      }
      body.append(root);
      return {
        onChart(chart) {
          const { symbol, timeframe } = chart.market;
          market.textContent = `${symbol} · ${timeframe}`;
        },
        destroy: () => root.remove(),
      };
    },
  });
}

function setEventMark(chart: Vela, mark: EventMarkOverlay) {
  chart.marks.defineGroup({ id: mark.group, label: 'Janus events', visible: true });
  chart.marks.set([{
    id: mark.id, time: mark.timeMs, group: mark.group,
    glyph: { color: mark.color ?? '#38bdf8', letter: mark.label },
    content: { text: mark.title },
  }]);
}

// Apache-2.0 in-memory engine. It accepts a title and produces an empty overlay.
const stubEngine: ScriptingEngine = {
  language: 'custom-stub',
  capabilities: { streaming: false, visibleRange: false, inputs: false },
  async prepare(source, instanceId) {
    return {
      language: this.language, inputs: [], meta: { title: source, overlay: true },
      reactsToViewport: false, token: instanceId,
    };
  },
  execute({ prepared }, handlers) {
    handlers.onModel({
      id: String(prepared.token), ...prepared.meta, paneHint: 'price',
      series: [], fills: [], backgrounds: [], priceLines: [], inputs: [], inputValues: {},
    });
    handlers.onDone?.();
    return { stop() {}, update() {}, setVisibleRange() {}, notifyBars() {} };
  },
};

function checkIndicators(
  chart: Vela,
  models: Map<string, IndicatorModel>,
  handles: Map<string, IndicatorHandle>,
  snapshot: BarSnapshot,
  indicators: IndicatorSeries[],
  finalOnly = false,
) {
  const scene = chart.inspect();
  const panes = chart.panes.list();
  const times = new Set(snapshot.bars.map(b => b.openMs));
  const checkedBars = finalOnly ? snapshot.bars.slice(-1) : snapshot.bars;
  const gaps = snapshot.meta.gaps;
  let comparedPoints = 0;
  let expectedNulls = 0;
  let actualNulls = 0;
  let missingPointNulls = 0;
  let alignmentErrors = 0;
  let gapViolations = 0;
  let maxDiff = 0;
  const results = indicators.map(({ spec, points }) => {
    const id = handles.get(spec.id)?.id;
    const summary = scene.indicators.find(i => i.id === id);
    const model = id && summary ? models.get(id) : undefined;
    const pane = panes.find(p => p.indicators.some(i => i.id === id));
    const study = ['rsi', 'macd', 'atr'].includes(spec.kind);
    // Derive the reference columns independently of the renderer's palette.
    const columns = [...new Set(points.flatMap(p => Object.keys(p.values)))];
    const histogramCount = spec.kind === 'macd' ? 1 : 0;
    const present = summary?.nativeType === (study ? PANEL : OVERLAY)
      && summary.series.line === columns.length - histogramCount
      && (summary.series.histogram ?? 0) === histogramCount
      && model?.series.length === columns.length
      && (spec.kind !== 'rsi' || (summary.priceLines === 2 && [30, 70].every(price =>
        model.priceLines.some(line => line.price === price && line.lineStyle === 'dashed'))));
    const byTime = new Map(points.map(p => [p.openMs, p.values]));
    if (byTime.size !== points.length || points.some(p => !times.has(p.openMs) && !inGap(p.openMs, gaps))) {
      alignmentErrors++;
    }
    const before = comparedPoints;
    for (const column of columns) {
      const plot = model?.series.find(s => s.title === column);
      if (!plot || plot.kind !== (column === 'histogram' ? 'histogram' : 'line')) {
        alignmentErrors++;
        continue;
      }
      const actual = new Map(plot.points.map(p => [p.time, p.value]));
      if (actual.size !== plot.points.length) alignmentErrors++;
      for (const p of plot.points) {
        if (inGap(p.time, gaps)) {
          if (p.value !== null) gapViolations++;
        } else if (!times.has(p.time)) alignmentErrors++;
      }
      for (const { openMs } of checkedBars) {
        const expected = byTime.get(openMs)?.[column];
        const value = actual.get(openMs);
        if (expected === undefined || inGap(openMs, gaps)) {
          if (value === null) missingPointNulls++;
          else alignmentErrors++;
          continue;
        }
        if (expected === null) expectedNulls++;
        if (value === null) actualNulls++;
        if (expected === null || value == null || !Number.isFinite(value)) {
          if (expected !== value) alignmentErrors++;
          continue;
        }
        comparedPoints++;
        maxDiff = Math.max(maxDiff, Math.abs(value - expected));
      }
    }
    return {
      kind: spec.kind, id, present, series: summary?.series,
      paneCorrect: pane?.kind === (study ? 'study' : 'price') && (!study || pane.indicators.length === 1),
      comparedPoints: comparedPoints - before,
    };
  });
  const allSeriesPresent = results.length === 8 && new Set(results.map(r => r.id)).size === 8
    && Object.keys(colors).every(kind => results.some(r => r.kind === kind && r.present));
  const panesCorrect = panes.length === 4 && panes.filter(p => p.kind === 'price').length === 1
    && results.every(r => r.paneCorrect);
  const maxAbsDiff = alignmentErrors || !comparedPoints ? null : maxDiff;
  return {
    allSeriesPresent, seriesCount: scene.totals.series, panesCorrect, paneKinds: panes.map(p => p.kind),
    comparedPoints, maxAbsDiff, alignmentErrors, expectedNulls, actualNulls, missingPointNulls,
    warmupNullsMatch: actualNulls === expectedNulls && alignmentErrors === 0,
    gapTimestamps: gaps.reduce((n, gap) => n + gap.missingBars, 0),
    gapsAbsentOrNull: gapViolations === 0,
    indicators: results,
    indicatorsVerified: allSeriesPresent && panesCorrect && maxAbsDiff === 0 && gapViolations === 0
      && results.every(r => r.comparedPoints > 0),
  };
}

export async function runGate4CanonicalIndicators(
  stage: HTMLElement,
  bundle?: CanonicalPocBundle,
  onCapture?: (name: string) => Promise<void>,
) {
  const activeBundle = bundle ?? buildFallbackCanonicalBundle();
  const { snapshot, indicators, updatedSnapshot, updatedIndicators } = activeBundle;
  const last = snapshot.bars.at(-1);
  if (!last) throw new Error('Gate 4 needs offline bars');
  const lines: PriceLineOverlay[] = [
    { id: 'entry', role: 'entry', label: 'Entry', price: last.close * 0.99, color: '#60a5fa', lineStyle: 'solid', untrustedText: true },
    { id: 'sl', role: 'stop_loss', label: '<b>SL</b>', price: last.close * 0.97, color: '#fb7185', lineStyle: 'dashed', untrustedText: true },
    { id: 'tp', role: 'take_profit', label: 'Take profit', price: last.close * 1.02, color: '#4ade80', lineStyle: 'dashed', untrustedText: true },
  ];
  const mark: EventMarkOverlay = {
    id: 'janus.event', timeMs: (snapshot.bars.at(-12) ?? last).openMs, kind: 'event',
    label: 'J', title: 'Janus snapshot event', group: 'janus.events', untrustedText: true,
  };

  // inspect() gives counts by kind in Vela 0.11.5. Retain the actual models mounted
  // by the native renderer: its updateIndicator applies value patches to these objects.
  const models = new Map<string, IndicatorModel>();
  const patched = new Set<string>();
  let lastBar: OHLCV | undefined;
  let canonicalMounts = 0;
  class ObservedRenderer extends NativeRenderer {
    override setBars(...args: Parameters<NativeRenderer['setBars']>) {
      super.setBars(...args);
      lastBar = args[0].at(-1);
    }
    override mountIndicator(model: IndicatorModel) {
      const handle = super.mountIndicator(model);
      if (model.native?.type === OVERLAY || model.native?.type === PANEL) canonicalMounts++;
      models.set(handle.id, model);
      return handle;
    }
    override updateIndicator(handle: IndicatorRenderHandle, patch: ScenePatch) {
      super.updateIndicator(handle, patch);
      if (patch.kind === 'value') patched.add(handle.id);
    }
    override removeIndicator(handle: IndicatorRenderHandle) {
      super.removeIndicator(handle);
      models.delete(handle.id);
    }
  }

  clearStage(stage);
  const box = createBox(stage);
  const prefix = `gate4-${++nextRun}/`;
  const handles = new Map<string, IndicatorHandle>();
  const removeLocale = registerLocale(zhHans);
  const removePanel = registerAiPanel(lines);
  let ws: VelaWorkspace | undefined;
  try {
    registerNatives();
    ws = new VelaWorkspace(box, {
      layout: false, symbol: 'BINANCE:BTCUSDT', timeframe: '1h', data: toVelaBars(activeBundle.snapshot.bars),
      animations: false, persist: false, locale: 'zh-CN', theme: 'dark', volume: false,
      renderer: ObservedRenderer,
    });
    await ws.chart.ready();
    const chart = ws.chart;
    function add(type: string, slotKey: string, data: Controller['data']) {
      controllers.set(slotKey, { data, gaps: snapshot.meta.gaps, starts: 0 });
      return chart.addNativeIndicator(type, { inputs: { slotKey } });
    }
    await Promise.all(indicators.map(series => {
      const { id, pane } = series.spec;
      const handle = add(pane === 'overlay' ? OVERLAY : PANEL, prefix + id, series);
      handles.set(id, handle);
      return ready(handle);
    }));
    await waitFrames(4);
    await waitMs(150);
    const initial = checkIndicators(chart, models, handles, snapshot, indicators);
    const dataWindowGroups = chart.renderer.dataWindowReadout()?.groups.map(g => g.name) ?? [];
    const dataWindowVerified = indicators.length === 8 && indicators.every(({ spec }) => {
      const handle = handles.get(spec.id);
      return handle && dataWindowGroups.includes(handle.title);
    });

    const priceHandle = add(PRICE_LINES, prefix + 'host/prices', lines);
    await ready(priceHandle);
    setEventMark(chart, mark);
    ws.context().togglePanel(AI_PANEL, true);
    await waitFrames(4);
    await waitMs(150);
    const mount = box.querySelector<HTMLElement>('#janus-external-panel-mount');
    const priceModel = models.get(priceHandle.id);
    const priceSummary = chart.inspect().indicators.find(i => i.id === priceHandle.id);
    const event = chart.marks.all().find(m => m.id === mark.id);
    const hostSlots = {
      priceLineRoles: lines.map(l => l.role),
      priceLines: priceSummary?.priceLines ?? 0,
      priceLinesVerified: priceSummary?.nativeType === PRICE_LINES && priceSummary.priceLines === 3
        && priceModel?.legend === false && lines.every(line =>
          priceModel.priceLines.some(p => p.price === line.price && p.title === line.label)),
      plainTextVerified: !!mount?.textContent?.includes('<b>SL</b>') && !mount.querySelector('b')
        && !!priceModel?.labels?.some(l => l.text === '<b>SL</b>'),
      eventMarkVerified: event?.group === mark.group && event.time === mark.timeMs
        && chart.marks.isGroupVisible(mark.group) && typeof event.content === 'object'
        && 'text' in event.content && event.content.text === mark.title,
      panelMounted: ws.context().panels.openId() === AI_PANEL
        && !!mount?.isConnected && mount.getBoundingClientRect().width > 0,
    };
    await onCapture?.('gate4-canonical-indicators.png');

    const handlesBefore = chart.indicators();
    const handleIdsBefore = handlesBefore.map(h => h.id);
    const paneCountBefore = chart.panes.list().length;
    const mountsBefore = canonicalMounts;
    await ws.chart.setMarket({
      symbol: 'BINANCE:BTCUSDT', timeframe: '1h', data: toVelaBars(activeBundle.updatedSnapshot.bars),
    });
    // setMarket blanks and restarts the natives under their existing ids. Measure
    // the subsequent host push separately so a structural remount cannot pass.
    const mountsAfterMarket = canonicalMounts;
    patched.clear();
    for (const series of updatedIndicators) {
      const slot = controllers.get(prefix + series.spec.id);
      if (!slot || Array.isArray(slot.data)) throw new Error(`Missing slot for ${series.spec.id}`);
      slot.data = series;
      slot.gaps = updatedSnapshot.meta.gaps;
      slot.emit?.();
    }
    await waitFrames(4);
    const handlesAfter = chart.indicators();
    const handleIdsAfter = handlesAfter.map(h => h.id);
    const paneCountAfter = chart.panes.list().length;
    const handlesStable = handlesBefore.length === handlesAfter.length
      && handlesBefore.every((h, i) => h === handlesAfter[i] && handleIdsBefore[i] === handleIdsAfter[i]);
    const tail = updatedSnapshot.bars.at(-1);
    const updatedBarVerified = !!tail && lastBar?.time === tail.openMs
      && lastBar.close === tail.close && lastBar.high === tail.high && lastBar.volume === tail.volume;
    const updated = checkIndicators(chart, models, handles, updatedSnapshot, updatedIndicators, true);
    const valuePatches = [...handles.values()].filter(h => patched.has(h.id)).length;
    const marketRendererMounts = mountsAfterMarket - mountsBefore;
    const pushRendererMounts = canonicalMounts - mountsAfterMarket;
    const restartedNatives = indicators.filter(s => (controllers.get(prefix + s.spec.id)?.starts ?? 0) > 1).length;
    const updatedMaxAbsDiff = updated.maxAbsDiff;
    const inPlaceUpdate = handlesStable && paneCountBefore === 4 && paneCountAfter === paneCountBefore
      && updatedBarVerified && valuePatches === 8 && pushRendererMounts === 0 && updated.indicatorsVerified;

    const registeredEngine = ws.chart.registerEngine('custom-stub', stubEngine) === chart;
    const test = await chart.runScript('Janus stub', { language: 'custom-stub' });
    const scriptingEngine = { registered: registeredEngine, executed: test.ok && test.run?.title === 'Janus stub' };
    test.remove();
    return {
      allAssertionsPassed: initial.indicatorsVerified && dataWindowVerified && hostSlots.priceLinesVerified
        && hostSlots.plainTextVerified && hostSlots.eventMarkVerified && hostSlots.panelMounted
        && inPlaceUpdate && scriptingEngine.registered && scriptingEngine.executed,
      pointSource: 'NativeRenderer models matched to chart.inspect() by handle id',
      ...initial, dataWindowGroups, dataWindowVerified, hostSlots,
      handleIdsBefore, handleIdsAfter, handlesStable, paneCountBefore, paneCountAfter,
      restartedNatives, marketRendererMounts, pushRendererMounts, valuePatches,
      updatedBarVerified, updatedMaxAbsDiff, updatedComparedPoints: updated.comparedPoints,
      inPlaceUpdate, scriptingEngine,
    };
  } finally {
    ws?.destroy();
    box.remove();
    removePanel();
    removeLocale();
    for (const key of controllers.keys()) if (key.startsWith(prefix)) controllers.delete(key);
    if (!controllers.size) {
      for (const type of registered) unregisterNativeIndicator(type);
      registered.clear();
    }
  }
}
