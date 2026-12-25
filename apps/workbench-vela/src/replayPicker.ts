import { barClose, normalizeVelaTimeframe, toVelaTimeframe, type VelaAdapter } from '@tragent-janus/adapter-vela';
import { barOpen, type Bar, type Timeframe } from '@tragent-janus/protocol';

export function selectedClose(bars: readonly Bar[], timeframe: Timeframe, time: number | null) {
  const bar = bars.find(item => item.openMs === time);
  if (!bar?.closed) return null;
  return Math.max(bar.closeMs, barClose(bar.openMs, toVelaTimeframe(timeframe)));
}

// Vela supplies the selected candle. Seek through Janus so data, AI and Pine
// all see the same cutoff, including on other grid cells.
export function pickReplay(adapter: VelaAdapter, seek: (ms: number) => void) {
  const ws = adapter.getWorkspace();
  const chart = ws.chart;
  const primary = chart === adapter.getChart();
  const tf = normalizeVelaTimeframe(chart.market.timeframe ?? '');
  const symbol = chart.market.symbol;
  if (!tf || !chart.replay.bounds) throw Error('当前图格还没有可回放的 K 线');
  const hint = document.createElement('div');
  hint.className = 'janus-replay-pick';
  const status = document.createElement('span');
  status.role = 'status';
  status.textContent = '在当前图格选择一根已收盘的 K 线开始回放';
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.textContent = '取消';
  hint.append(status, cancel);
  ws.root.append(hint);
  const tool = chart.drawings.getTool();
  chart.drawings.setTool(null);
  const renderer = chart.renderer;
  const drawingsInteractive = renderer.get('drawingsInteractive') ?? true;
  const crosshairOverride = renderer.get('crosshairOverride') ?? null;
  renderer.set({ drawingsInteractive: false, crosshairOverride: { horizontal: false } });
  const off = [
    ws.on('cell:active', stop), ws.on('layout:changed', stop),
    chart.on('market:changed', market => {
      if (market.symbol !== symbol || normalizeVelaTimeframe(market.timeframe) !== tf) stop();
    }),
    renderer.onClick(({ time, paneKind }) => {
      const bounds = chart.replay.bounds;
      const end = adapter.getReplayState().asOfMs ?? Date.now();
      const valid = paneKind !== 'study' && bounds && time != null && time >= bounds.first && time <= bounds.last && barOpen(time, tf) === time;
      const ms = !valid ? null : primary ? selectedClose(adapter.getDisplayedBars(), tf, time)
        : barClose(time, toVelaTimeframe(tf));
      if (ms === null || ms > end) {
        status.textContent = '请选择当前图格内已收盘的 K 线';
        return;
      }
      stop();
      seek(ms);
    }),
  ];
  function escape(event: KeyboardEvent) {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    stop();
  }
  function stop() {
    if (!off.length) return;
    document.removeEventListener('keydown', escape, true);
    for (const unsubscribe of off.splice(0)) unsubscribe();
    hint.remove();
    renderer.set({ drawingsInteractive, crosshairOverride });
    if (tool && !chart.drawings.getTool()) chart.drawings.setTool(tool);
  }
  cancel.onclick = stop;
  document.addEventListener('keydown', escape, true);
  return stop;
}
