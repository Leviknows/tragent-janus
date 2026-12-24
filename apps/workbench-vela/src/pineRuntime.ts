import { formatMarketId } from '@tragent-janus/protocol';
import type { ScriptingEngine, Vela, VelaAdapter } from '@tragent-janus/adapter-vela';

export const maxSource = 32_000;
export const example = `//@version=6
indicator("Janus EMA", overlay=true)
length = input.int(20, "Length", minval=1)
plot(ta.ema(close, length), title="EMA", color=color.orange, linewidth=2)`;

export const strategyExample = `//@version=6
strategy("Janus MA Cross", overlay=true, initial_capital=1000000)
fast = ta.sma(close, 10)
slow = ta.sma(close, 30)
plot(fast, title="Fast", color=color.teal)
plot(slow, title="Slow", color=color.orange)
if ta.crossover(fast, slow)
    strategy.entry("Long", strategy.long)
if ta.crossunder(fast, slow)
    strategy.close("Long")`;

export type PineRun = NonNullable<Awaited<ReturnType<Vela['runScript']>>['run']>;
type WorkerEngine = ScriptingEngine & { terminate(): void };
const format = new Intl.NumberFormat('zh-CN', { maximumSignificantDigits: 8 });
const num = (n?: number | null) => n == null || !Number.isFinite(n) ? '—' : format.format(n);

export function summarize(run: PineRun): string {
  const s = run.strategy;
  const count = s ? s.wins + s.losses + s.even : 0;
  const parts = [run.title, new Date(run.time).toISOString(), run.forming ? '未收盘' : '已收盘'];
  if (!run.complete) parts.push('历史加载中');
  if (s) parts.push('模拟净盈亏 ' + num(s.netPnl), '权益 ' + num(s.equity),
    '最大回撤 ' + num(s.maxDrawdown), '平仓 ' + count, '胜率 ' + (count ? (s.wins * 100 / count).toFixed(1) + '%' : '—'));
  for (const [key, value] of Object.entries(run.plots).slice(0, 10)) parts.push(key + ' ' + num(value));
  if (run.warnings.length) parts.push('提示 ' + run.warnings[0]?.message);
  return parts.join(' · ').slice(0, 2_000);
}

export function errorLine(message: string): number | undefined {
  const match = /(?:line\s*[:=]?\s*|\()(\d+)\b/i.exec(message);
  return match ? Number(match[1]) : undefined;
}

let Engine: (new () => WorkerEngine) | undefined;
async function loadWorker(): Promise<WorkerEngine> {
  // An explicit retry after installation should bypass a cached failed module load.
  try {
    if (!Engine) {
      const path = '/janus-pine.mjs?load=' + Date.now();
      const plugin = await import(/* @vite-ignore */ path);
      Engine = plugin.PineWorkerEngine as new () => WorkerEngine;
    }
    return new Engine();
  } catch {
    throw new Error('未加载本地 Pine 扩展。请先在项目根目录运行 pnpm pine:install，再点运行。扩展采用 AGPL-3.0。');
  }
}

type Target = Pick<VelaAdapter, 'getChart' | 'getCurrentSnapshot' | 'getReplayState' | 'whenReady'>;
export function pineContext(adapter: Target) {
  const meta = adapter.getCurrentSnapshot()?.meta;
  if (!meta?.barCount || meta.asOfMs !== null || adapter.getReplayState().active) return null;
  return formatMarketId(meta.market) + ' · ' + meta.timeframe;
}

// A worker can ask the Vela provider for secondary (e.g. higher-timeframe)
// data. Don't read the shared live cache for demos or reply across a mode change.
export function guardedEngine(engine: WorkerEngine, current: () => boolean, live: () => boolean): ScriptingEngine {
  const check = () => {
    if (!current()) throw new Error('图表已切换，请重新运行。');
  };
  return {
    language: engine.language, capabilities: engine.capabilities,
    async prepare(source, id) {
      check();
      const prepared = await engine.prepare(source, id);
      check();
      return prepared;
    },
    execute(request, handlers) {
      check();
      const fetch = request.fetchSeries;
      return engine.execute({
        ...request,
        async fetchSeries(symbol, timeframe, range) {
          check();
          if (!fetch || !live()) throw new Error('跨品种和跨周期脚本需要实时行情连接。');
          try {
            const bars = await fetch(symbol, timeframe, range);
            check();
            return live() ? bars : [];
          } finally {
            // The add-on posts its response even after terminate(), which can
            // lazily respawn the retired worker. Release that worker as well.
            if (!current()) setTimeout(() => engine.terminate(), 0);
          }
        },
      }, {
        ...handlers,
        onModel(model) { if (current()) handlers.onModel(model); },
      });
    },
  };
}

export interface PineStatus {
  busy: boolean;
  mounted: boolean;
  run?: PineRun;
  error?: string;
}

export function createPineSession(adapter: Target, changed: (state: PineStatus) => void, load = loadWorker, live = () => false) {
  let generation = 0;
  let chart: Vela | undefined;
  let context: string | null = null;
  let worker: WorkerEngine | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: { id: string; source: string; version?: string } | undefined;
  let active: { id: string; source: string; run?: PineRun; version?: string } | undefined;
  let off: (() => void)[] = [];

  function publish(error?: string) {
    changed({ busy: !!pending, mounted: !!active, run: active?.run, error });
  }

  function reset(error?: string) {
    generation++;
    clearTimeout(timer);
    for (const stop of off.splice(0)) stop();
    const previous = chart;
    chart = undefined;
    const removeIds = [pending?.id, active?.id];
    pending = undefined;
    active = undefined;
    context = null;
    try {
      for (const handle of previous?.indicators() ?? []) if (removeIds.includes(handle.id)) handle.remove();
    } finally {
      worker?.terminate();
      worker = undefined;
      publish(error);
    }
  }

  function refresh() {
    if (chart && (context !== pineContext(adapter) || chart !== adapter.getChart())) reset();
  }

  async function execute(source: string) {
    if (pending) return;
    const next = pineContext(adapter);
    if (!next) return publish('请等待主图加载完成，回放期间暂停 Pine。');
    if (!source.trim() || source.length > maxSource) return publish('请输入 1 至 32,000 个字符的脚本。');
    const [version, declaration] = source.split('\n').map(line => line.trim())
      .filter(line => line && (!line.startsWith('//') || line.startsWith('//@version=')));
    if (!/^\/\/@version=\s*[56]$/.test(version ?? '') || !/^(?:indicator|strategy)\s*\(/.test(declaration ?? '')) {
      return publish('请使用 Pine Script v5 或 v6 的 indicator() 或 strategy() 脚本。');
    }
    refresh();
    const id = 'local-pine-' + crypto.randomUUID();
    const target = adapter.getChart();
    context = next;
    chart = target;
    pending = { id, source };
    const current = ++generation;
    const valid = () => {
      if (generation !== current) return false;
      refresh();
      return generation === current;
    };
    publish();
    timer = setTimeout(() => {
      if (valid()) reset('脚本运行超时，已终止计算。请简化脚本。');
    }, 20_000);
    try {
      await adapter.whenReady();
      if (!valid()) return;
      if (!worker) {
        const engine = await load();
        if (!valid()) { engine.terminate(); return; }
        worker = engine;
        const currentTarget = () => worker === engine && chart === target && next === pineContext(adapter) && target === adapter.getChart();
        target.registerEngine('pine', guardedEngine(engine, currentTarget, live));
        off = [
          target.on('script:run', run => {
            if (pending?.id === run.id) {
              // Commit a replacement only after its first successful run.
              clearTimeout(timer);
              const old = active;
              active = pending;
              pending = undefined;
              if (old) target.indicators().find(handle => handle.id === old.id)?.remove();
            }
            if (active?.id !== run.id) return;
            active.run = run;

            publish();
          }),
          target.on('indicator:removed', event => {
            if (pending?.id === event.id) {
              clearTimeout(timer);
              pending = undefined;
            } else if (active?.id === event.id) active = undefined;
            else return;
            if (!active && !pending) reset();
            else publish();
          }),
          target.on('indicator:visibility', event => {
            if (active?.id !== event.id || event.visible) return;
            active.run = undefined;
            publish();
          }),
          target.on('indicator:inputs', event => {
            if (active?.id !== event.id) return;
            active.run = undefined;
            publish();
          }),
          target.on('indicator:error', event => {
            if (pending?.id === event.id) fail(event.error);
            else if (active?.id === event.id) {
              active.run = undefined;
              publish(event.error.message);
            }
          }),
        ];
      }
      // Own the listeners so removing a script during compilation can cancel everything.
      // A worker result has a bar timestamp, but no tick version. Bind once
      // before dispatch, never relabel a late result with a newer snapshot.
      pending.version = adapter.getCurrentSnapshot()?.meta.snapshotVersion;
      target.addIndicator(source, { id, language: 'pine' });
    } catch (error) {
      if (valid()) fail(error);
    }
  }

  function fail(error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    if (!active) return reset(message);
    clearTimeout(timer);
    const id = pending?.id;
    pending = undefined;
    chart?.indicators().find(handle => handle.id === id)?.remove();
    publish(message);
  }

  function share(source: string) {
    refresh();
    if (!source.trim() || source.length > maxSource) return;
    const run = active?.run;
    const snapshot = adapter.getCurrentSnapshot();
    const last = snapshot?.bars.at(-1);
    if (!pending && run && run.complete && run.time === last?.openMs && active?.source === source &&
        active.version === snapshot?.meta.snapshotVersion &&
        chart?.indicators().some(h => h.id === run.id && h.visible && h.source === source)) {
      return { source, result: summarize(run) };
    }
    return { source };
  }
  return { execute, reset, refresh, share };
}
