import { defaultToolbar, type Vela, type VelaAdapter } from '@tragent-janus/adapter-vela';
import './drawingPicker.css';

const favoritesKey = 'janus:vela:drawing-tools:v1';

export function createDrawingPicker() {
  const root = document.createElement('div');
  root.className = 'janus-drawing-picker';
  const search = document.createElement('input');
  search.type = 'search';
  search.placeholder = '搜索主图画线工具';
  search.setAttribute('aria-label', search.placeholder);
  const list = document.createElement('div');
  const empty = document.createElement('p');
  empty.className = 'muted-note';
  empty.setAttribute('role', 'status');
  root.append(search, list, empty);

  let current: Vela | undefined;
  let off: (() => void)[] = [];
  function dispose() {
    for (const unsubscribe of off.splice(0)) unsubscribe();
    current = undefined;
  }

  function bind(adapter: VelaAdapter) {
    const chart = adapter.getChart();
    if (current === chart) return;
    dispose();
    current = chart;
    const { drawings } = chart;
    function buildRows() {
      return defaultToolbar(chart.i18n).groups.flatMap(group => group.tools.map(tool => {
        const row = document.createElement('div');
        const select = document.createElement('button');
        const star = document.createElement('button');
        select.type = star.type = 'button';
        select.textContent = tool.label;
        select.onclick = () => {
          const workspace = adapter.getWorkspace();
          const primary = workspace.cells().find(cell => cell.chart === chart);
          if (!primary || current !== chart) return;
          workspace.setActiveCell(primary.id);
          drawings.setTool(tool.type);
          primary.host?.focus({ preventScroll: true });
        };
        star.onclick = () => drawings.setFavorite(tool.type, !drawings.isFavorite(tool.type));
        row.append(select, star);
        return { row, select, star, tool, key: [tool.label, tool.type, group.label].join(' ').toLowerCase() };
      }));
    }
    let rows = buildRows();
    // Only tool names are portable. Vela's full workspace persistence is off.
    try {
      const saved: unknown = JSON.parse(localStorage.getItem(favoritesKey) ?? 'null');
      if (Array.isArray(saved)) {
        const types = new Set(saved);
        drawings.setFavorites(rows.map(({ tool }) => tool.type).filter(type => types.has(type)));
      }
    } catch { /* Disabled storage leaves native favorites available in this tab. */ }
    list.replaceChildren(...rows.map(item => item.row));

    // Keep the input and buttons mounted through quote, drawing and favorite updates.
    function refresh() {
      const query = search.value.trim().toLowerCase();
      let count = 0;
      for (const { row, select, star, tool, key } of rows) {
        const favorite = drawings.isFavorite(tool.type);
        row.hidden = query ? !key.includes(query) : !favorite;
        if (row.hidden) {
          if (row.contains(document.activeElement)) search.focus();
          continue;
        }
        count++;
        select.setAttribute('aria-pressed', String(drawings.getTool() === tool.type));
        star.textContent = favorite ? '★' : '☆';
        star.setAttribute('aria-pressed', String(favorite));
        star.title = (favorite ? '取消收藏 ' : '收藏 ') + tool.label;
        star.setAttribute('aria-label', star.title);
      }
      empty.hidden = count > 0;
      empty.textContent = query ? '未找到画线工具' : '点击 ☆ 收藏工具，即可在这里快速使用。';
    }
    search.oninput = refresh;
    search.onkeydown = event => {
      if (event.isComposing || event.key !== 'Enter') return;
      event.preventDefault();
      rows.find(item => !item.row.hidden)?.select.click();
    };
    function rebuild() {
      rows = buildRows();
      list.replaceChildren(...rows.map(item => item.row));
      refresh();
    }
    off = [
      chart.on('drawing:favorites', ({ favorites }) => {
        try { localStorage.setItem(favoritesKey, JSON.stringify(favorites)); } catch { /* Keep in memory. */ }
        refresh();
      }),
      chart.on('drawing:tool', refresh),
      chart.on('drawing:types', rebuild), chart.on('locale:changed', rebuild),
    ];
    refresh();
  }

  return { root, bind, dispose };
}
