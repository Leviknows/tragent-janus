import { normalizeVelaTimeframe, serializedToDrawingIr, type VelaAdapter } from '@tragent-janus/adapter-vela';
import {
  formatMarketId, parseMarketId, OrderBookSchema, RecentTradesSchema, filterDrawingsForReplay,
  type Bar, type BarSnapshot, type ChartInsights, type MarketRef, type Timeframe,
} from '@tragent-janus/protocol';
import { type Frame, reviewFrame } from './chartReview';
import { fetchMarket } from './market';
import type { BridgeClient } from './bridgeClient';
import { tpoProfile } from './tpoProfile';
import { tradeFootprint } from './tradeFlowData';

const changing = new WeakMap<VelaAdapter, number>();
export function beginMarketChange(adapter: VelaAdapter, revision: number) {
  changing.set(adapter, revision);
  return () => {
    if (changing.get(adapter) === revision) changing.delete(adapter);
  };
}

export function targetOf(adapter: VelaAdapter, primary = false) {
  if (changing.has(adapter)) throw Error('正在切换图表，请稍候');
  const ws = adapter.getWorkspace();
  const cell = primary ? ws.cells().find(c => c.chart === adapter.getChart())! : ws.active;
  const chart = cell.chart;
  const main = chart === adapter.getChart();
  const meta = adapter.getCurrentSnapshot()?.meta;
  if (!meta) throw Error('请等待行情加载');
  const symbol = chart.market.symbol ?? cell.symbol;
  const market = parseMarketId(chart.data.canonicalSymbol(symbol) ?? symbol);
  const timeframe = normalizeVelaTimeframe(chart.market.timeframe ?? cell.timeframe);
  if (main && (formatMarketId(market) !== formatMarketId(meta.market) || timeframe !== meta.timeframe)) {
    throw Error('图表与行情尚未同步');
  }
  if (!timeframe) throw Error('此周期暂不支持问答');
  const asOfMs = adapter.getReplayState().asOfMs ?? meta.asOfMs;
  const target = [adapter.getGridLayout(), cell.id, formatMarketId(market), timeframe, asOfMs ?? 'live'].join('/');
  return { cell, chart, main, market, timeframe, asOfMs, target };
}

export function pickBars(bars: readonly Bar[], from: number, to: number) {
  const low = Math.min(from, to), high = Math.max(from, to);
  return bars.filter(b => b.openMs >= low && b.openMs <= high).slice(-1500);
}

export function profileAt(bars: readonly Bar[], timeframe: Timeframe, cutoff: number | null) {
  const sample = cutoff === null ? bars : bars.filter(b => b.closed && b.closeMs <= cutoff);
  return tpoProfile(sample, timeframe, 24, 20) ?? undefined;
}

function contextData(adapter: VelaAdapter, snapshot: BarSnapshot, primary = false): ChartInsights {
  const { chart, timeframe, asOfMs } = targetOf(adapter, primary);
  const { bars } = snapshot;
  // Do not export worker scripts or their input values via generic insight reads.
  const readout = chart.indicators().some(i => i.id.startsWith('local-pine-')) ? null : chart.renderer.dataWindowReadout();
  const native = readout && JSON.stringify(readout);
  return {
    native: native && native.length <= 24000 && asOfMs === null ? readout! : undefined,
    tpo: profileAt(bars, timeframe, asOfMs),
  };
}

export async function liveInsights(bridge: BridgeClient, market: MarketRef) {
  const [depth, tape] = await Promise.all([
    bridge.rpc('get_order_book', { market }).then(value => OrderBookSchema.parse(value)),
    bridge.rpc('get_recent_trades', { market }).then(value => RecentTradesSchema.parse(value)),
  ]);
  if ([depth, tape].some(sample => formatMarketId(sample.market) !== formatMarketId(market))) throw Error('行情品种已变化');
  const sample = tradeFootprint(tape.trades, 50);
  if (!sample) return { depth };
  const { trades, ...data } = sample;
  return { depth, footprint: { ...data, receivedAtMs: tape.receivedAtMs, count: trades.length } };
}

export async function viewportInsights(adapter: VelaAdapter, bridge: BridgeClient) {
  const { market, asOfMs, target } = targetOf(adapter, true);
  const live = asOfMs == null ? await liveInsights(bridge, market).catch(() => ({})) : {};
  if (target !== targetOf(adapter, true).target) throw Error('图表已变化');
  // Quote ticks can arrive during the two live reads. Pair the native display
  // and TPO with the current viewport, leaving each tape/book timestamp intact.
  const snapshot = adapter.getCurrentSnapshot()!;
  return { ...contextData(adapter, snapshot, true), ...live };
}

export function reviewContext(adapter: VelaAdapter, bridge: BridgeClient) {
  let secondary: { target: string; snapshot: BarSnapshot } | undefined;
  let focus: { target: string; from: number; to: number } | undefined;
  let range = 'recent';
  let off: (() => void) | undefined;
  const target = () => targetOf(adapter);

  async function load(market: MarketRef, timeframe: Timeframe, asOfMs: number | null, limit = 320) {
    const { snapshot } = await fetchMarket(bridge, { market, timeframe, asOfMs, limit }, false);
    if (formatMarketId(snapshot.meta.market) !== formatMarketId(market) || snapshot.meta.timeframe !== timeframe ||
        snapshot.meta.asOfMs !== asOfMs || !snapshot.bars.length) throw Error('图格数据不匹配或为空');
    return snapshot;
  }

  async function prepare() {
    const at = target();
    if (at.main) return;
    const snapshot = await load(at.market, at.timeframe, at.asOfMs, 1500);
    if (target().target !== at.target || target().chart !== at.chart) throw Error('已切换图格');
    secondary = { target: at.target, snapshot };
  }

  function publicDrawings() {
    const at = target();
    if (at.main) return adapter.getDrawings().filter(d => d.visible && !d.meta.private);
    if (at.asOfMs !== null || adapter.getDefaultOwnerPrivate()) return [];
    return filterDrawingsForReplay(at.chart.drawings.toJSON().drawings
      .filter(d => d.visible && !d.id.startsWith('janus-public:')).map(d => {
        const item = serializedToDrawingIr(d, undefined, { author: 'owner', private: false, asOfMs: at.asOfMs, now: d.createdAt });
        return { ...item, id: d.id };
      }), at.asOfMs);
  }
  function frame(): Frame {
    const at = target();
    const snap = at.main ? adapter.getCurrentSnapshot() : secondary?.target === at.target ? secondary.snapshot : null;
    if (!snap) throw Error('请先读取当前图格');
    const bars = at.main ? adapter.getDisplayedBars() : snap.bars;
    const visible = at.chart.getVisibleRange();
    const base: Frame = at.main ? reviewFrame(adapter.getViewportSnapshot(), bars) : {
      market: at.market, timeframe: at.timeframe, snapshotVersion: snap.meta.snapshotVersion,
      visibleFromMs: visible?.from ?? bars[0]!.openMs, visibleToMs: visible?.to ?? bars.at(-1)!.openMs,
      asOfMs: at.asOfMs, recentBars: bars.slice(-60),
      drawings: publicDrawings(),
    };
    base.target = at.target;
    base.asOfMs = at.asOfMs;
    base.insights = contextData(adapter, snap);
    if (range !== 'recent') {
      const bounds = range === 'visible' ? { from: base.visibleFromMs, to: base.visibleToMs }
        : focus?.target === at.target ? focus : undefined;
      if (!bounds) throw Error('请重新框选时间区间');
      base.selectedBars = pickBars(bars, bounds.from, bounds.to);
      if (!base.selectedBars.length) throw Error('选区超出行情快照，请调整范围');
    }
    return base;
  }
  function select(next: string, note: (s: string) => void) {
    off?.(); off = undefined;
    range = next;
    focus = undefined;
    if (next !== 'pick') return;
    const at = target();
    let first: number | null = null;
    note('依次点选区间起止两根 K 线');
    off = at.chart.renderer.onClick(({ time }) => {
      if (time == null || at.target !== target().target) return;
      if (first === null) { first = time; note('已选起点，再点选终点'); return; }
      focus = { target: at.target, from: first, to: time };
      off?.(); off = undefined;
      note('已选 ' + [first, time].sort((a,b) => a-b).map(n => new Date(n).toISOString().slice(0,16)).join(' 至 ') + ' UTC');
    });
  }
  async function capture() {
    const { chart, main } = target();
    if (main) return adapter.captureImage('png', 1, true);
    // Secondary drawings do not have a privacy sidecar. Explicit references
    // travel as structured data; omit all sketches from a secondary image.
    const hidden = chart.drawings.toJSON().drawings.map(d => ({ ...d, visible: false }));
    try {
      chart.drawings.setExternalDrag(hidden);
      const image = chart.renderer.screenshotCanvas();
      if (!image) throw Error('截图失败');
      return image.toDataURL('image/png');
    } finally { chart.drawings.setExternalDrag(null); }
  }
  async function extras(frames: Timeframe[], orderflow: boolean): Promise<ChartInsights> {
    const at = target();
    if (orderflow && at.asOfMs !== null) throw Error('回放中不可附加实时数据');
    const result: ChartInsights = orderflow ? await liveInsights(bridge, at.market) : {};
    if (frames.length) result.frames = await Promise.all(frames.map(async timeframe => {
      const { meta, bars } = await load(at.market, timeframe, at.asOfMs, 120);
      return { timeframe, snapshotVersion: meta.snapshotVersion, bars: bars.slice(-120) };
    }));
    if (at.target !== target().target || at.chart !== target().chart) throw Error('已切换图格');
    return result;
  }
  return { target, frame, publicDrawings, prepare, select, extras, capture, reset() {
    off?.(); off = undefined; focus = secondary = undefined; range = 'recent';
  } };
}
