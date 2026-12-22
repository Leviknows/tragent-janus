import type { DrawingLabel, IndicatorHandle, PriceLine, Vela } from '@luxalgo/vela';
import {
  getNativeIndicator, registerNativeIndicator, stableSeriesId,
  type NativeIndicator, type NativeIndicatorContext, type NativeIndicatorOutput,
} from '@luxalgo/vela/plugin';
import {
  CanonicalIndicatorKindSchema, JanusServiceError,
  type CanonicalIndicatorKind, type Gap, type IndicatorPoint, type IndicatorSeries,
  type PriceLineOverlay, type PriceLineRole,
} from '@tragent-janus/protocol';

export const CANONICAL_OVERLAY_TYPE = 'janus.canonical.overlay';
export const CANONICAL_PANEL_TYPE = 'janus.canonical.panel';
export const PRICE_LINES_TYPE = 'janus.canonical.pricelines';

const palette: Record<CanonicalIndicatorKind, Record<string, string>> = {
  ema: { ema: '#fbbf24' },
  sma: { sma: '#60a5fa' },
  vegas: { fast: '#f472b6', mid: '#fb923c', slow: '#e879f9' },
  boll: { upper: '#67e8f9', middle: '#cbd5e1', lower: '#2dd4bf' },
  vwap: { vwap: '#a3e635' },
  rsi: { rsi: '#c4b5fd' },
  macd: { macd: '#38bdf8', signal: '#f59e0b', histogram: '#22c55e' },
  atr: { atr: '#fb7185' },
};

const roleColors: Record<PriceLineRole, string> = {
  entry: '#3b82f6', stop_loss: '#ef4444', take_profit: '#22c55e',
  liquidation: '#f97316', reference: '#a855f7', custom: '#94a3b8',
};

export function checkCanonicalSeries(series: readonly IndicatorSeries[], version: string): void {
  for (const { spec, snapshotVersion } of series) {
    if (spec.source !== 'canonical' || snapshotVersion !== version ||
        !CanonicalIndicatorKindSchema.safeParse(spec.kind).success) {
      throw new JanusServiceError('INVALID_PARAMS', 'Expected canonical indicators for this snapshot', 400);
    }
  }
}

export function sanitizeOverlayLabel(label: string): string {
  return label.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ').trim();
}

function canonicalOutput(ctx: NativeIndicatorContext, data: IndicatorSeries, gaps: readonly Gap[]): NativeIndicatorOutput {
  const kind = CanonicalIndicatorKindSchema.parse(data.spec.kind);
  const id = sanitizeOverlayLabel(data.spec.id);
  const byTime = new Map<number, IndicatorPoint['values']>();
  for (const { openMs, values } of data.points) {
    if (!gaps.some(({ fromMs, toMs }) => openMs >= fromMs && openMs <= toMs)) byTime.set(openMs, values);
  }

  // Vela needs one output per displayed bar, even when the snapshot has no matching point.
  const bars = ctx.bars();
  return {
    // Vela remounts a model if its title changes. Keep it stable across parameter updates.
    title: `Janus ${kind.toUpperCase()}${id && id !== kind ? ' · ' + id : ''}`,
    series: Object.entries(palette[kind]).map(([column, color], ordinal) => {
      const histogram = kind === 'macd' && column === 'histogram';
      const plot = histogram ? 'histogram' : 'line';
      return {
        id: stableSeriesId({ instanceId: ctx.id, kind: plot, title: column, ordinal }),
        title: column,
        paneId: '',
        kind: plot,
        style: histogram
          ? { color, width: 1, lineStyle: 'solid', base: 0 }
          : { color, width: 2, lineStyle: 'solid' },
        points: bars.map(({ time }) => {
          const value = byTime.get(time)?.[column] ?? null;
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

function priceOutput(ctx: NativeIndicatorContext, lines: readonly PriceLineOverlay[]): NativeIndicatorOutput {
  const time = ctx.bars().at(-1)?.time;
  const priceLines: PriceLine[] = [];
  const labels: DrawingLabel[] = [];
  for (const [ordinal, line] of lines.entries()) {
    const identity = { instanceId: ctx.id, title: line.id, ordinal };
    const color = line.color ?? roleColors[line.role];
    const text = sanitizeOverlayLabel(line.label);
    priceLines.push({
      id: stableSeriesId({ ...identity, kind: 'hline' }),
      paneId: '', title: text, price: line.price, color, lineStyle: line.lineStyle ?? 'solid', width: 1,
    });
    // Vela paints the stroke without its title. Anchor plain text at the last bar.
    if (time !== undefined) labels.push({
      id: stableSeriesId({ ...identity, kind: 'label' }),
      paneId: '', xloc: 'bar_time', x: time, yloc: 'price', y: line.price,
      text, style: 'label_right', color, textColor: '#0f172a',
      size: 'small', textAlign: 'right', fontFamily: 'default',
    });
  }
  return { priceLines, labels };
}

type SlotData = IndicatorSeries | readonly PriceLineOverlay[];

interface Slot<T extends SlotData = SlotData> {
  data: T;
  gaps: readonly Gap[];
  emit?: () => void;
}

// setMarket recreates native instances but preserves their slotKey input.
const controllers = new Map<string, Slot>();

function createNative(): NativeIndicator {
  let slotKey: string;
  let slot: Slot | undefined;
  let ctx: NativeIndicatorContext | undefined;

  function emit() {
    if (!ctx || !slot || slot.emit !== emit) return;
    const { data, gaps } = slot;
    ctx.emit('spec' in data ? canonicalOutput(ctx, data, gaps) : priceOutput(ctx, data));
  }
  function resume() {
    if (!slot || controllers.get(slotKey) !== slot) return;
    slot.emit = emit;
    emit();
  }
  function suspend() {
    if (slot?.emit === emit) slot.emit = undefined;
  }
  return {
    start(context, inputs) {
      slotKey = String(inputs.slotKey);
      slot = controllers.get(slotKey);
      // A queued start can finish after the chart and its slots have been cleared.
      if (!slot) return;
      ctx = context;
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

// A second module load must publish into the map read by the already registered factory.
type NativeFactory = typeof createNative & { controllers?: Map<string, Slot> };
const factory = Object.assign(createNative, { controllers });

export function ensureCanonicalNativesRegistered(): void {
  for (const type of [CANONICAL_OVERLAY_TYPE, CANONICAL_PANEL_TYPE, PRICE_LINES_TYPE]) {
    if (getNativeIndicator(type)) continue;
    registerNativeIndicator({
      type,
      title: type === PRICE_LINES_TYPE ? 'Janus levels' : 'Janus canonical',
      overlay: type !== CANONICAL_PANEL_TYPE,
      paneHint: type === CANONICAL_PANEL_TYPE ? 'new' : 'price',
      multiInstance: true,
      legend: type !== PRICE_LINES_TYPE,
      catalog: false,
      waitsForHistory: false,
      inputsSchema: () => [],
      defaultInputs: () => ({ slotKey: '' }),
      create: factory,
    });
  }
}

interface OwnedSlot<T extends SlotData = SlotData> {
  slotKey: string;
  slot: Slot<T>;
  handle: IndicatorHandle;
  slots: Map<string, Slot>;
}

function mount<T extends SlotData>(
  chart: Vela, type: string, slotKey: string, data: T, gaps: readonly Gap[] = [],
): OwnedSlot<T> {
  ensureCanonicalNativesRegistered();
  const create: NativeFactory | undefined = getNativeIndicator(type)?.create;
  const slots = create?.controllers ?? controllers;
  const slot = { data, gaps };
  slots.set(slotKey, slot);
  try {
    const handle = chart.addNativeIndicator(type, { inputs: { slotKey } });
    return { slotKey, slot, handle, slots };
  } catch (error) {
    slots.delete(slotKey);
    throw error;
  }
}

function liveIds(chart: Vela): Set<string> {
  return new Set(chart.indicators().map(handle => handle.id));
}

function release({ slotKey, slot, handle, slots }: OwnedSlot, live?: ReadonlySet<string>): void {
  slots.delete(slotKey);
  slot.emit = undefined;
  if (live?.has(handle.id)) handle.remove();
}

export class VelaCanonicalManager {
  private readonly instancePrefix = `janus-${crypto.randomUUID()}/`;
  private readonly studies: OwnedSlot<IndicatorSeries>[] = [];
  private prices?: OwnedSlot<readonly PriceLineOverlay[]>;

  replace(chart: Vela, series: readonly IndicatorSeries[], gaps: readonly Gap[] = []): void {
    const live = liveIds(chart);
    // The backend can default multiple instances of a kind to the same spec.id.
    const key = (index: number, id: string) => `${this.instancePrefix}study/${index}/${id}`;
    if (series.length === this.studies.length && series.every(({ spec }, index) => {
      const current = this.studies[index];
      return current?.slotKey === key(index, spec.id) && current.slot.data.spec.kind === spec.kind
        && current.slot.data.spec.pane === spec.pane && live.has(current.handle.id);
    })) {
      series.forEach((data, index) => {
        const { slot } = this.studies[index]!;
        slot.data = data;
        slot.gaps = gaps;
        slot.emit?.();
      });
      return;
    }

    for (const study of this.studies) release(study, live);
    this.studies.length = 0;
    for (const [index, data] of series.entries()) {
      const type = data.spec.pane === 'overlay' ? CANONICAL_OVERLAY_TYPE : CANONICAL_PANEL_TYPE;
      this.studies.push(mount(chart, type, key(index, data.spec.id), data, gaps));
    }
  }

  active(chart: Vela): IndicatorSeries[] {
    const live = liveIds(chart);
    return this.studies.filter(({ handle }) => live.has(handle.id)).map(({ slot }) => slot.data);
  }

  setPriceLines(chart: Vela, lines: readonly PriceLineOverlay[]): void {
    if (this.prices) {
      const { handle, slot } = this.prices;
      if (liveIds(chart).has(handle.id)) {
        slot.data = lines;
        slot.emit?.();
        return;
      }
      release(this.prices);
      this.prices = undefined;
    }
    if (lines.length) this.prices = mount(chart, PRICE_LINES_TYPE, this.instancePrefix + 'prices', lines);
  }

  clear(chart?: Vela): void {
    const live = chart && liveIds(chart);
    for (const study of this.studies) release(study, live);
    this.studies.length = 0;
    if (this.prices) release(this.prices, live);
    this.prices = undefined;
  }
}
