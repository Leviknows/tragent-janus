import {
  IndicatorBase, pluginKey, type Chart, type DataSeries, type IndicatorDescriptor,
  type IndicatorOutput, type IndicatorPlot, type IndicatorValue,
} from '@tradecanvas/chart';
import { CanonicalIndicatorKindSchema, JanusServiceError, type IndicatorSeries } from '@tragent-janus/protocol';

const palette = {
  sma: ['#f472b6'], ema: ['#60a5fa'], vegas: ['#eab308', '#818cf8', '#c084fc'],
  boll: ['#38bdf8', '#fbbf24', '#38bdf8'], vwap: ['#2dd4bf'], rsi: ['#c084fc'],
  atr: ['#f59e0b'], macd: ['#38bdf8', '#fb923c', '#22c55e', '#ef4444'],
};

function pluginId(kind: string, slot: number): string {
  return `janus-${kind}-${slot}`;
}

export function checkCanonicalSeries(series: readonly IndicatorSeries[], version: string): void {
  for (const { spec, snapshotVersion } of series) {
    if (spec.source !== 'canonical' || snapshotVersion !== version ||
        !CanonicalIndicatorKindSchema.safeParse(spec.kind).success) {
      throw new JanusServiceError('INVALID_PARAMS', 'Expected canonical indicators for this snapshot', 400);
    }
  }
}

/** IndicatorBase paints descriptor plots, including histograms, on the native pane scale. */
export class CanonicalIndicator extends IndicatorBase {
  readonly descriptor: IndicatorDescriptor;
  private readonly byTime = new Map<number, IndicatorValue>();

  constructor({ spec, points }: IndicatorSeries, slot: number) {
    super();
    const kind = CanonicalIndicatorKindSchema.parse(spec.kind);
    const keys = new Set<string>();
    for (const { openMs, values } of points) {
      const row: IndicatorValue = {};
      for (const [key, value] of Object.entries(values)) {
        keys.add(key);
        if (value !== null) row[key] = value;
      }
      if (Object.keys(row).length) this.byTime.set(openMs, row);
    }
    const plots: IndicatorPlot[] = [...keys].map((key, i) => {
      const title = key.replace(/[^a-zA-Z0-9_]/g, '').slice(0, 32);
      if (kind === 'macd' && key === 'histogram') {
        return { key, title, color: 2, downColor: 3, kind: 'histogram', tone: 'sign' };
      }
      return { key, title, color: i, kind: 'line' };
    });
    const period = typeof spec.params.period === 'number' ? spec.params.period : '';
    const name = `${kind.toUpperCase()} ${period}`.trim();
    this.descriptor = {
      id: pluginId(kind, slot),
      name: `Janus · ${name}`, shortName: `J·${name}`,
      placement: ['rsi', 'macd', 'atr'].includes(kind) ? 'panel' : 'overlay',
      defaultConfig: {},
      defaultStyle: { colors: palette[kind] },
      plots,
      scale: kind === 'macd' ? { zero: true } : kind === 'rsi' ? { min: 0, max: 100 } : undefined,
      levels: kind === 'rsi' ? [30, 70] : undefined,
    };
  }

  calculate(data: DataSeries): IndicatorOutput {
    // Join on the displayed bars, never by array offset. Missing/warm-up rows stay gaps.
    const values = new Map<number, IndicatorValue>();
    const series = data.map(({ time }) => {
      const row = this.byTime.get(time);
      if (row) values.set(time, row);
      return row ?? null;
    });
    return { values, series };
  }

  clear(): void {
    this.byTime.clear();
  }
}

export class CanonicalIndicators {
  private readonly plugins: CanonicalIndicator[] = [];
  private readonly registeredIds = new Set<string>();
  private series: readonly IndicatorSeries[] = [];

  active(chart: Chart): IndicatorSeries[] {
    // A user may have removed a study via the native object tree or legend.
    const ids = new Set(chart.getActiveIndicators().map(item => item.id));
    return this.series.filter(({ spec }, slot) => ids.has(pluginId(spec.kind, slot)));
  }

  replace(chart: Chart, series: readonly IndicatorSeries[]): void {
    // Also remove copies made by the native picker, leaving client studies untouched.
    const old = chart.getActiveIndicators().filter(item => this.registeredIds.has(item.id));
    // A new tick usually changes only the points. Preserve the user's panes,
    // visibility and styles, and avoid adding an undo step for every tick.
    if (series.length && series.length === this.plugins.length && series.every(({ spec }, slot) => {
      const id = pluginId(spec.kind, slot);
      return this.plugins[slot]?.descriptor.id === id && old.some(item => item.id === id);
    })) {
      series.forEach((item, slot) => {
        const plugin = new CanonicalIndicator(item, slot);
        chart.replaceIndicator(plugin);
        this.plugins[slot]!.clear();
        this.plugins[slot] = plugin;
      });
      this.series = [...series];
      return;
    }
    if (old.length) chart.removeIndicators(old.map(item => item.instanceId));
    for (const plugin of this.plugins) {
      chart.plugins.unregister(pluginKey({ kind: 'indicator', plugin }));
      // The engine keeps its own descriptor registry after plugin unregistration.
      plugin.clear();
    }
    this.plugins.length = 0;
    this.series = [...series];
    series.forEach((item, slot) => {
      const plugin = new CanonicalIndicator(item, slot);
      const { id, placement } = plugin.descriptor;
      this.plugins.push(plugin);
      this.registeredIds.add(id);
      chart.plugins.register({ kind: 'indicator', plugin });
      chart.addIndicator(id, {}, placement === 'panel' ? 'bottom' : undefined);
    });
  }
}
