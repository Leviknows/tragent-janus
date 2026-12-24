import {
  defaultToolbar, registerWidgetAction, type VelaAdapter, type WidgetContext,
} from '@tragent-janus/adapter-vela';
import { classifyGesture, dragDismisses } from '@luxalgo/vela-ui/drawer';
import { formatMarketId } from '@tragent-janus/protocol';
import { nativePresets, preferencesSchema, timeframePins, type WorkspacePreferences } from './localTools';
import { appearanceSchema } from './appearance';
import { addOwnerDrawing } from './commands';
import './workspaceExtras.css';

const pinKey = 'janus:vela:timeframe-favorites:v1';

// Only explicitly portable settings leave the workspace. Do not serialize Vela's
// document directly: it includes pooled cells, private drawings and script state.
export function capturePreferences(adapter: VelaAdapter): WorkspacePreferences {
  const ws = adapter.getWorkspace();
  const state = ws.getState();
  const tools = adapter.getChart().drawings;
  const drawingTools = { magnet: tools.getSnapMode(), stay: tools.getStayMode() };
  const looks = preferencesSchema.shape.drawingTools.safeParse({ ...state.drawingTools, ...drawingTools });
  const indicatorPresets = Object.fromEntries(Object.entries(state.indicatorPresets ?? {})
    .filter(([key, value]) => nativePresets.safeParse({ [key]: value }).success));
  return preferencesSchema.parse({
    timezone: state.timezone, panels: state.panels, trackSizes: state.trackSizes,
    favorites: tools.favorites(), timeframeFavorites: state.timeframeFavorites ?? [],
    indicatorPresets, drawingTools: looks.success ? looks.data : drawingTools,
    cells: ws.cells().map(cell => {
      const saved = state.charts.find(item => item.id === cell.id);
      const config = appearanceSchema.shape.config.safeParse(cell.chart.renderer.getConfig());
      return { config: config.success ? config.data : undefined, watermark: saved?.watermark,
        replayWatermark: saved?.replayWatermark, indicatorTitles: saved?.indicatorTitles,
        indicatorValues: saved?.indicatorValues, statuslineParts: saved?.statuslineParts };
    }),
  });
}

export function restorePreferences(adapter: VelaAdapter, preferences?: WorkspacePreferences) {
  if (!preferences) return;
  const prefs = preferencesSchema.parse(preferences);
  const ws = adapter.getWorkspace();
  const current = ws.getState();
  const cells = ws.cells();
  // Preserve live slot identities so Vela applies the shell fields in place.
  // Never pass imported cell content, links or indicator ledgers to applyState.
  if (cells.some((cell, i) => current.charts[i]?.id !== cell.id)) return;
  const charts = current.charts.map((chart, i) => {
    if (i >= cells.length) return chart; // dormant cells from this live instance
    const { id, session, scaleBeforeCompare, ext } = chart;
    const { config, ...display } = prefs.cells?.[i] ?? {};
    return { id, session, scaleBeforeCompare, ext, ...display, rendererConfig: config };
  });
  // Imported styles have no labels. Keep local named styles, including any
  // private annotation, if an imported name is already in use.
  const templates = { ...current.drawingTools?.templates };
  for (const [type, looks] of Object.entries(prefs.drawingTools?.templates ?? {})) {
    const local = Object.hasOwn(templates, type) ? templates[type] ?? [] : [];
    const names = new Set(local.flatMap(item =>
      item && typeof item === 'object' && 'name' in item ? [item.name] : []));
    templates[type] = [...local, ...looks.filter(look => !names.has(look.name))];
  }
  ws.applyState({
    version: 1, charts, sync: current.sync, layout: current.layout, activeCellId: current.activeCellId,
    timezone: prefs.timezone ?? current.timezone, panels: prefs.panels ?? current.panels, ext: current.ext,
    indicatorPresets: prefs.indicatorPresets && { ...current.indicatorPresets, ...prefs.indicatorPresets },
    drawingTools: prefs.drawingTools && {
      ...prefs.drawingTools,
      defaults: { ...current.drawingTools?.defaults, ...prefs.drawingTools.defaults },
      templates,
    },
    trackSizes: prefs.trackSizes ?? current.trackSizes, timeframeFavorites: prefs.timeframeFavorites,
  });
  const d = adapter.getChart().drawings;
  if (prefs.favorites) {
    const allowed = new Set(defaultToolbar(adapter.getChart().i18n).groups.flatMap(group => group.tools.map(t => t.type)));
    d.setFavorites(prefs.favorites.filter(id => allowed.has(id)));
  }
}

// Some public feeds omit mintick. Match the observed display precision in
// that case so pointer interpolation does not produce fictitious price digits.
export function roundToChartPrecision(value: number, prices: number[]) {
  if (!prices.length) return value;
  const places = prices.map(price => {
    const [coefficient, exponent = '0'] = String(price).split('e');
    return (coefficient!.split('.')[1]?.length ?? 0) - Number(exponent);
  });
  return Number(value.toFixed(Math.min(14, Math.max(2, ...places))));
}

interface Axis {
  pane: { id: string; kind: string }; min: number; max: number; height: number;
  priceToY(price: number): number;
}

// The Vela context pointer is null over the price gutter. Invert the native
// price-axis hook instead of assuming linear scales or guessing from the bars.
export function axisPrice(axis: Pick<Axis, 'min' | 'max' | 'height' | 'priceToY'>, y: number) {
  let lo = axis.min, hi = axis.max;
  if (!(y >= 0 && y <= axis.height && hi > lo)) return;
  const a = axis.priceToY(lo), b = axis.priceToY(hi);
  if (!Number.isFinite(a) || !Number.isFinite(b) || a === b || y < Math.min(a, b) || y > Math.max(a, b)) return;
  for (let i = 0; i < 52; ++i) {
    const mid = (lo + hi) / 2, at = axis.priceToY(mid);
    if (!Number.isFinite(at)) return;
    if ((at < y) === (a < b)) lo = mid;
    else hi = mid;
  }
  const price = (lo + hi) / 2;
  return Number.isFinite(price) && price > 0 ? price : undefined;
}

type Extras = { adapter: VelaAdapter; live(): boolean; notify(message: string): void; price(value: number): void };
export function setupWorkspaceExtras({ adapter, live, notify, price }: Extras) {
  type Quote = { key: string; value: number; time: number; text: string };
  let current: WidgetContext['chart'] | undefined;
  let off = () => {};
  let axis: Axis | undefined;
  let gutter: number | undefined;
  let picked: Quote | undefined;
  let pointer: WidgetContext['pointer'];
  const controller = new AbortController();
  const { signal } = controller;
  setupSheets(signal);
  const key = () => {
    const meta = adapter.getCurrentSnapshot()?.meta;
    if (!meta || !current || current !== adapter.getChart()) return;
    return [formatMarketId(meta.market), meta.timeframe, current.market.symbol, current.market.timeframe,
      adapter.getReplayState().asOfMs, live()].join('|');
  };
  document.addEventListener('contextmenu', event => {
    gutter = undefined;
    picked = undefined;
    pointer = undefined;
    if (!current || !axis || !(event.target instanceof Element)) return;
    const host = adapter.getWorkspace().cells().find(cell => cell.chart === current)?.host;
    if (!host || !host.contains(event.target)) return;
    const panes = current.renderer.get('paneScales');
    const pane = Array.isArray(panes) && panes.find(p => p.id === axis?.pane.id && p.kind === 'price');
    if (pane) gutter = axisPrice(axis, event.clientY - host.getBoundingClientRect().top - pane.top);
  }, { capture: true, signal });
  const stops: Array<() => void> = [];
  for (const target of ['context:body', 'context:price-axis'] as const) {
    const body = target === 'context:body';
    for (const [index, caption] of ['复制价格', '在此价格添加提醒', '绘制水平线'].entries()) {
      let label = caption;
      stops.push(registerWidgetAction({
        id: 'janus.' + target + '.' + index, target, get label() { return label; },
        order: (body ? -29 : -90) + index, icon: ['copy', 'bell', 'minus'][index],
        when(ctx) {
          if (!current || ctx.chart !== current || !ctx.pointer || (index === 1 && !live())) return false;
          const version = key();
          if (!version) return false;
          if (pointer !== ctx.pointer) {
            const p = ctx.pointer;
            const value = body && p.paneKind != null ? (p.paneKind === 'price' ? p.price ?? gutter : null) : gutter;
            const time = p.time ?? adapter.getDisplayedBars().at(-1)?.openMs;
            if (!value || value <= 0 || !Number.isFinite(value) || time == null) return false;
            const tick = current.symbolFacts()?.mintick;
            const rounded = tick && tick > 0 ? Math.round(value / tick) * tick :
              roundToChartPrecision(value, adapter.getDisplayedBars().slice(-30).map(b => b.close));
            if (!(rounded > 0)) return false;
            const text = String(Number(rounded.toPrecision(13)));
            picked = { key: version, time, text, value: Number(text) };
            pointer = p;
          }
          if (!picked || picked.key !== version) return false;
          label = caption + ' ' + picked.text;
          return true;
        },
        async run(ctx) {
          const point = picked;
          if (!point || ctx.chart !== current || pointer !== ctx.pointer || point.key !== key()) return notify('图表已变化，请重新选取价位');
          picked = undefined;
          try {
            if (index === 0) {
              await navigator.clipboard.writeText(point.text);
              notify('已复制 ' + point.text);
            } else if (index === 1 && live()) {
              adapter.openExternalPanel('janus.alerts', true);
              price(point.value);
            } else if (index === 2) {
              addOwnerDrawing(adapter, { kind: 'horizontal_line', anchors: [{ timeMs: point.time, price: point.value }] });
            }
          } catch { notify('无法完成价位操作'); }
        },
      }));
    }
  }
  function bind() {
    const chart = adapter.getChart();
    if (chart === current) return;
    off();
    current = chart;
    picked = axis = undefined;
    const ws = adapter.getWorkspace();
    const hook = (ticks: Axis) => {
      if (ticks.pane.kind === 'price' && current === chart) axis = ticks;
      return null;
    };
    if (!chart.renderer.get('priceAxisTicks')) chart.renderer.set('priceAxisTicks', hook);
    // Use Vela's own starred interval chips and persist just their identifiers.
    try {
      const pins = timeframePins.parse(JSON.parse(localStorage.getItem(pinKey) ?? '[]'));
      if (pins.length) restorePreferences(adapter, { timeframeFavorites: pins });
    } catch { /* Keep the built-in menu usable with disabled storage. */ }
    const unsubscribe = ws.on('state:changed', () => {
      if (current !== chart) return;
      try {
        const choices = timeframePins.parse(ws.getState().timeframeFavorites ?? []);
        localStorage.setItem(pinKey, JSON.stringify(choices));
      } catch { /* Settings remain available in the current session. */ }
    });
    off = () => {
      unsubscribe();
      if (chart.renderer.get('priceAxisTicks') === hook) chart.renderer.set('priceAxisTicks', null);
    };
  }
  bind();
  return { bind, destroy() {
    controller.abort();
    off();
    stops.forEach(stop => stop());
    current = undefined;
  } };
}

function setupSheets(signal: AbortSignal) {
  const panels = '.janus-sd-panel,.janus-id-panel,.janus-hub-panel';
  let drag: { panel: HTMLElement; start: number; left: number; id: number } | undefined;
  document.addEventListener('pointerdown', event => {
    if (!matchMedia('(max-width: 670px)').matches || !event.isPrimary || event.button !== 0) return;
    if (!(event.target instanceof Element) || event.target.closest('button,input,select')) return;
    const header = event.target.closest<HTMLElement>('[data-slot="dialog-header"]');
    const panel = header?.closest<HTMLElement>(panels);
    if (!panel || !header) return;
    header.setPointerCapture(event.pointerId);
    drag = { panel, start: event.clientY, left: event.clientX, id: event.pointerId };
    panel.dataset.dragging = 'true';
  }, { signal });
  document.addEventListener('pointermove', event => {
    if (event.pointerId !== drag?.id) return;
    const gesture = classifyGesture(event.clientX - drag.left, event.clientY - drag.start, {
      canSwipe: false, scrolled: false, hScrollable: false,
    });
    if (gesture !== 'drag') {
      drag.panel.style.removeProperty('translate');
      return;
    }
    drag.panel.style.translate = '0 ' + Math.max(0, event.clientY - drag.start) + 'px';
  }, { signal });
  function finish(event: PointerEvent) {
    if (event.pointerId !== drag?.id) return;
    const { panel, start } = drag;
    drag = undefined;
    delete panel.dataset.dragging;
    const dismiss = panel.style.translate && dragDismisses(event.clientY - start, panel.clientHeight);
    panel.style.removeProperty('translate');
    if (event.type === 'pointerup' && dismiss && panel.checkVisibility()) {
      panel.querySelector<HTMLButtonElement>('.vela-dialog-close')?.click();
    }
  }
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) {
    document.addEventListener(type, finish, { signal });
  }
}
