import {
  drawingIrToSerialized, normalizeVelaTimeframe, serializedToDrawingIr, type Vela, type VelaAdapter,
} from '@tragent-janus/adapter-vela';
import { parseMarketId } from '@tragent-janus/protocol';
import { openDrawingDocument, type StoragePort } from './drawingDocuments';

// Each secondary owns its sketches. Only the adapter may project a public
// primary copy or an accepted review into this cell. Replay drafts are temporary.
export function bindCellDrawings(
  adapter: VelaAdapter, id: string, chart: Vela, storage: StoragePort,
  demo: () => boolean, notify: (s: string) => void,
) {
  const drawings = chart.drawings;
  // Vela's symbol clear would discard accepted layers before the adapter's
  // load:start handler can park them. Swap just the local layer after it runs.
  drawings.setClearOnSymbolChange(false);
  let current: ReturnType<typeof openDrawingDocument> | undefined;
  let scope = '';
  let restoring = false;
  let retired = false;

  function identity() {
    const { symbol, timeframe } = chart.market;
    if (!symbol || !timeframe || !adapter.getCurrentSnapshot()) return '';
    return JSON.stringify([symbol, timeframe, demo(), adapter.getReplayState().active]);
  }
  function restore() {
    if (retired || restoring) return;
    restoring = true;
    try {
      const { symbol, timeframe } = chart.market;
      scope = identity();
      current = undefined;
      const tf = normalizeVelaTimeframe(timeframe ?? '');
      if (scope && symbol && tf && !adapter.getReplayState().active) {
        const market = parseMarketId(chart.data.canonicalSymbol(symbol) ?? symbol);
        current = openDrawingDocument(storage, market, tf, demo(), id);
      }
      const overlays = drawings.all().filter(d => adapter.isSecondaryOverlay(id, d));
      const local = current?.items.map((item, index) => drawingIrToSerialized(item, item.id, index)) ?? [];
      drawings.fromJSON({ version: 1, drawings: [...local, ...overlays] });
    } catch {
      current = undefined;
      drawings.fromJSON({ version: 1, drawings: drawings.all().filter(d => adapter.isSecondaryOverlay(id, d)) });
      notify('图格绘图不可用，已暂停自动保存');
    } finally { restoring = false; }
  }
  function refresh() {
    if (scope !== identity()) restore();
  }
  function save() {
    if (retired || restoring || !current || scope !== identity()) return;
    try {
      const local = drawings.all().filter(d => !adapter.isSecondaryOverlay(id, d));
      const items = local.map(d => ({
        ...serializedToDrawingIr(d, undefined, { author: 'owner', private: false, asOfMs: null, now: d.createdAt }),
        id: d.id,
      }));
      if (!current.save(items)) {
        restore();
        notify('另一页面已更新此图格，已载入最新画线');
      }
    } catch { notify('无法保存此图格的绘图'); }
  }
  function onStorage(event: StorageEvent) {
    if (current && (event.key === null || event.key === current.key) && current.stale()) restore();
  }
  const off = [
    chart.on('load:start', refresh), chart.on('market:changed', refresh), chart.on('load:end', refresh),
    // Vela emits "created" synchronously, before the review sidecar has bound its id.
    chart.on('drawing:created', () => queueMicrotask(save)),
    chart.on('drawing:edited', save), chart.on('drawing:history', save), chart.on('drawing:removed', save),
  ];
  window.addEventListener('storage', onStorage);
  function dispose() {
    retired = true;
    window.removeEventListener('storage', onStorage);
    for (const stop of off.splice(0)) stop();
  }
  refresh();
  return { refresh, dispose };
}
