import { defaultToolbar, iconEl, registerIcon, type Vela, type VelaAdapter } from '@tragent-janus/adapter-vela';
import './drawingPicker.css';

const favoritesKey = 'janus:vela:drawing-tools:v1';

const stripKey = 'janus:vela:drawing-strip:v1';

// Both the floating toolbar and the flyout use icons from Vela, never saved markup.
export function drawingIcon(tool: { type: string; icon: string }) {
  const id = 'janus-tool-' + tool.type;
  registerIcon(id, tool.icon);
  return id;
}

export function createDrawingPicker() {
  const root = document.createElement('div');
  root.className = 'janus-drawing-picker';
  const search = document.createElement('input');
  search.type = 'search';
  search.placeholder = '搜索主图画线工具';
  search.title = '↑ ↓ 选择，回车绘制，Esc 清空';
  search.setAttribute('aria-label', search.placeholder);
  const list = document.createElement('div');
  const empty = document.createElement('p');
  empty.className = 'muted-note';
  empty.setAttribute('role', 'status');
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.textContent = '主图收藏栏';
  toggle.className = 'janus-strip-toggle';
  const strip = document.createElement('div');
  strip.className = 'janus-drawing-strip';
  strip.setAttribute('role', 'group');
  strip.setAttribute('aria-label', '主图画线收藏栏');
  strip.onpointerdown = event => event.stopPropagation();
  strip.onclick = event => event.stopPropagation();
  let shown = false;
  try { shown = localStorage.getItem(stripKey) === 'true'; } catch { /* Keep the default. */ }
  root.append(search, toggle, list, empty);

  let current: Vela | undefined;
  let off: (() => void)[] = [];
  function dispose() {
    for (const unsubscribe of off.splice(0)) unsubscribe();
    root.onkeydown = search.oninput = toggle.onclick = null;
    strip.replaceChildren();
    strip.remove();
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
    function setShown(value: boolean) {
      shown = value;
      try { localStorage.setItem(stripKey, String(shown)); } catch { /* Session only. */ }
      shortcuts();
    }
    toggle.onclick = () => setShown(!shown);
    function shortcuts() {
      toggle.setAttribute('aria-pressed', String(shown));
      strip.replaceChildren();
      strip.remove();
      if (!shown) return;
      for (const type of drawings.favorites()) {
        const row = rows.find(item => item.tool.type === type);
        if (!row) continue;
        const action = document.createElement('button');
        action.type = 'button';
        action.dataset.tool = type;
        action.title = row.tool.label;
        action.setAttribute('aria-label', action.title);
        action.append(iconEl(drawingIcon(row.tool)));
        action.onclick = () => {
          if (current === chart && drawings.isFavorite(type)) row.select.click();
        };
        strip.append(action);
      }
      if (!strip.childElementCount) return;
      const close = document.createElement('button');
      close.type = 'button';
      close.setAttribute('aria-label', '隐藏主图收藏栏');
      close.append(iconEl('close'));
      close.onclick = () => setShown(false);
      strip.append(close);
      adapter.getWorkspace().cells().find(cell => cell.chart === chart)?.host?.append(strip);
      reflectTool();
    }
    function reflectTool() {
      const current = drawings.getTool();
      for (const item of strip.querySelectorAll('button[data-tool]')) {
        item.setAttribute('aria-pressed', String(item.getAttribute('data-tool') === current));
      }
    }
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
      reflectTool();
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
    root.onkeydown = event => {
      if (event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
      const visible = rows.filter(item => !item.row.hidden);
      if (event.key === 'Enter' && event.target === search) {
        event.preventDefault();
        visible[0]?.select.click();
      } else if (event.key === 'Escape' && search.value) {
        event.preventDefault();
        event.stopPropagation();
        search.value = '';
        search.focus();
        refresh();
      } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const index = visible.findIndex(item => item.row.contains(document.activeElement));
        const next = index + (event.key === 'ArrowDown' ? 1 : -1);
        const target = index === -1 && next < 0 ? visible.at(-1) : visible[next];
        (target?.select ?? search).focus();
      }
    };
    function rebuild() {
      rows = buildRows();
      shortcuts();
      list.replaceChildren(...rows.map(item => item.row));
      refresh();
    }
    off = [
      chart.on('drawing:favorites', ({ favorites }) => {
        try { localStorage.setItem(favoritesKey, JSON.stringify(favorites)); } catch { /* Keep in memory. */ }
        shortcuts();
        refresh();
      }),
      chart.on('drawing:tool', refresh),
      chart.on('drawing:types', rebuild), chart.on('locale:changed', rebuild),
    ];
    shortcuts();
    refresh();
  }

  return { root, bind, dispose };
}
