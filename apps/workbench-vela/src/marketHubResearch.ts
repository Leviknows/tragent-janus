import { createContextMenu } from '@luxalgo/vela-ui/context-menu';
import { createButton } from '@luxalgo/vela-ui/button';
import { createDataTable, type DataTableColumn } from '@luxalgo/vela-ui/data-table';
import { createSparkline } from '@luxalgo/vela-ui/sparkline';
import type { Bar, SymbolCatalogEntry as Entry } from '@tragent-janus/protocol';
import { marketLabel, maxComparisons, node, percent, tint } from './marketHubCompare';
import {
  columnIds, equalWeightFiveDays, readColumns, researchColumns, researchMetrics, bandOf, distribution, moveBands, withinBounds,
  type ResearchField, type NumericField, type ResearchBounds,
} from './marketHubModel';

interface ResearchDeps {
  favorites(): ReadonlySet<string>;
  update(next: Set<string>): void;
  compare(ids: string[]): void;
  inspect(entry: Entry): void;
  openChart(entry: Entry): void;
  retry(): void;
  active(): boolean;
  history: ReadonlyMap<string, readonly Bar[] | null>;
}

type Row = { entry: Entry; id: string; stats?: ReturnType<typeof researchMetrics> };
const storage = 'janus:vela-hub-columns:v1';

export function createResearch(deps: ResearchDeps) {
  const el = node('section', 'mh-study');
  const top = node('div', 'mh-study-bar');
  const footer = node('div', 'mh-study-bar');
  const brief = node('div', 'mh-brief');
  const note = node('div', 'mh-note');
  const panel = node('div', 'mh-fields');
  const controls: ReturnType<typeof createButton>[] = [];
  const action = (label: string, run: () => void, variant: 'secondary' | 'ghost' | 'outline' = 'ghost') => {
    const handle = createButton({ size: 'sm', text: label, variant, onClick: () => {
      if (deps.active()) run();
    } });
    controls.push(handle);
    return handle;
  };
  let rows: Entry[] = [];
  const ranges: ResearchBounds = new Map();
  const chips = node('div', 'mh-study-bar');
  const histogram = node('div', 'mh-distribution');
  const samples = new WeakMap<readonly Bar[], { end: number; stats: ReturnType<typeof researchMetrics> }>();
  let band = -1;
  let order = [...columnIds];
  let undo: { ids: string[]; remove: boolean } | undefined;
  let anchor = '';
  let marked = new Set<string>();
  let available = new Set<string>();
  let signature = '';
  try { order = readColumns(JSON.parse(localStorage.getItem(storage) ?? 'null')); } catch { /* use defaults */ }

  const metric = node('select', 'mh-select');
  metric.setAttribute('aria-label', '数值筛选指标');
  for (const id of columnIds) if (id !== 'spark') metric.add(new Option(researchColumns[id], id));
  const bound = (name: string) => {
    const input = node('input', 'mh-select');
    input.placeholder = name;
    input.type = 'number';
    input.step = 'any';
    input.setAttribute('aria-label', name);
    input.oninput = () => {
      if (!deps.active()) return;
      const field = metric.value as NumericField;
      const lo = min.value === '' ? null : min.valueAsNumber;
      const hi = max.value === '' ? null : max.valueAsNumber;
      if (lo == null && hi == null) ranges.delete(field);
      else ranges.set(field, [lo, hi]);
      render();
    };
    return input;
  };
  const min = bound('最小值'), max = bound('最大值');
  const unit = node('span', 'mh-note');
  function syncRange() {
    const [lo, hi] = ranges.get(metric.value as NumericField) ?? [null, null];
    min.value = lo == null ? '' : String(lo);
    max.value = hi == null ? '' : String(hi);
    unit.textContent = metric.value === 'ratio' ? '×' : '%';
  }
  metric.onchange = syncRange;
  syncRange();
  const reset = action('清除筛选', () => { ranges.clear(); band = -1; syncRange(); render(); });
  function showFilters() {
    chips.replaceChildren();
    for (const [key, [lo, hi]] of ranges) {
      const remove = node('button', 'mh-chip', researchColumns[key] + ' ' + (lo ?? '−∞') +
        ' 至 ' + (hi ?? '∞') + (key === 'ratio' ? '×' : '%') + ' ×');
      remove.setAttribute('aria-label', '移除筛选 ' + researchColumns[key]);
      if (lo != null && hi != null && lo > hi) remove.textContent = researchColumns[key] + ' 最小值不能超过最大值 ×';
      remove.onclick = () => { if (deps.active() && chips.contains(remove)) { ranges.delete(key); syncRange(); render(); } };
      chips.append(remove);
    }
    chips.hidden = !ranges.size;
    reset.setDisabled(!ranges.size && band < 0);
  }
  const bandButtons = moveBands.map((label, i) => {
    const item = node('button', 'mh-band');
    const size = node('strong');
    item.append(node('span', '', label), size);
    item.dataset.tone = i < 3 ? 'down' : i > 3 ? 'up' : 'flat';
    item.onclick = () => { if (deps.active()) { band = band === i ? -1 : i; render(); } };
    histogram.append(item);
    return { item, size };
  });
  const fields = action('列设置', () => {
    panel.hidden = !panel.hidden;
    fields.el.setAttribute('aria-expanded', String(!panel.hidden));
  }, 'outline');
  panel.hidden = true;
  const count = node('span', 'mh-note');
  const retry = action('重试', deps.retry);
  top.append(metric, min, node('span', 'mh-note', '至'), max, unit, reset.el, fields.el, retry.el,
    node('span', 'mh-space'), count);

  const selection = node('span', 'mh-note');
  const all = action('全选结果', () => {
    marked = marked.size === available.size ? new Set() : new Set(available);
    anchor = '';
    render();
  });
  const compare = action('收益对比', () => {
    if (marked.size >= 2 && marked.size <= maxComparisons) deps.compare([...marked]);
  }, 'secondary');
  const add = action('加入自选', () => change(false));
  const remove = action('移出自选', () => change(true));
  const revert = action('撤销', () => {
    if (!undo) return;
    const updated = new Set(deps.favorites());
    for (const id of undo.ids) {
      if (undo.remove) updated.add(id);
      else updated.delete(id);
    }
    undo = undefined;
    deps.update(updated);
  }, 'outline');
  footer.append(all.el, selection, compare.el, add.el, remove.el, revert.el);
  const host = node('div', 'mh-study-list');
  el.append(top, chips, panel, brief, histogram, host, footer, note);
  let target: Entry | undefined;
  const menu = createContextMenu({
    target: host, host: el,
    items(event) {
      const id = event.target instanceof Element ? event.target.closest('tr')?.querySelector<HTMLElement>('button[data-id]')?.dataset.id : null;
      target = id && available.has(id) ? rows.find(r => r.marketId === id) : undefined;
      if (!target || !deps.active()) return null;
      return [{ id: 'details', label: '研究 ' + target.market.symbol }, { id: 'chart', label: '主图查看' },
        { id: 'toggle', label: deps.favorites().has(target.marketId) ? '移出自选' : '加入自选' }];
    },
    onSelect(command) {
      const row = target;
      if (!row || !available.has(row.marketId) || !deps.active()) return;
      if (command === 'details') deps.inspect(row);
      if (command === 'chart') deps.openChart(row);
      if (command === 'toggle') { marked = new Set([row.marketId]); change(deps.favorites().has(row.marketId)); }
    },
  });

  function change(removing: boolean) {
    const updated = new Set(deps.favorites());
    const ids = [...marked].filter(id => available.has(id) && updated.has(id) === removing);
    if (!ids.length) return;
    for (const id of ids) {
      if (removing) updated.delete(id);
      else updated.add(id);
    }
    undo = { ids, remove: removing };
    marked.clear();
    deps.update(updated);
  }

  function syncActions() {
    const size = marked.size;
    all.setDisabled(!available.size);
    all.setText(size && size === available.size ? '取消全选' : '全选结果');
    compare.setDisabled(size < 2 || size > maxComparisons);
    selection.textContent = '已选 ' + size + ' · 可对比 2–' + maxComparisons + ' 个';
    add.setDisabled(![...marked].some(id => !deps.favorites().has(id)));
    remove.setDisabled(![...marked].some(id => deps.favorites().has(id)));
    revert.el.hidden = !undo;
    if (undo) revert.setText('撤销' + (undo.remove ? '移出' : '加入') + ' ' + undo.ids.length + ' 个');
  }

  function checkbox({ id }: Row) {
    const input = node('input');
    input.type = 'checkbox';
    input.checked = marked.has(id);
    input.dataset.id = id;
    input.setAttribute('aria-label', '选择 ' + id);
    input.onclick = event => {
      if (!deps.active() || !host.contains(input)) return;
      // Read the displayed order, including sorts performed by the UI kit.
      const boxes = [...host.querySelectorAll<HTMLInputElement>('input[data-id]')];
      const first = boxes.findIndex(box => box.dataset.id === anchor);
      const last = boxes.indexOf(input);
      const set = event.shiftKey && first !== -1 ? boxes.slice(Math.min(first, last), Math.max(first, last) + 1) : [input];
      for (const box of set) {
        box.checked = input.checked;
        if (box.checked) marked.add(box.dataset.id!);
        else marked.delete(box.dataset.id!);
      }
      anchor = id;
      syncActions();
    };
    return input;
  }

  function symbol({ id, entry }: Row) {
    const item = node('button', 'mh-pair');
    item.dataset.id = id;
    item.title = '查看行情详情 ' + id;
    item.append(node('strong', '', (deps.favorites().has(id) ? '★ ' : '') + entry.market.symbol),
      node('small', '', marketLabel(entry)));
    item.onclick = () => { if (deps.active() && host.contains(item)) deps.inspect(entry); };
    return item;
  }

  function column(id: ResearchField): DataTableColumn<Row> {
    return {
      id, header: researchColumns[id], align: 'end',
      sort: id === 'spark' ? undefined : row => row.stats?.[id] ?? -Infinity,
      cell({ stats }) {
        if (!stats) return '—';
        if (id === 'spark') return stats.spark.length ?
          createSparkline({ values: stats.spark, baseline: 0, width: 78, height: 23, area: true }).el : '—';
        const value = stats[id];
        if (value == null) return '—';
        if (id !== 'ratio') return percent(value);
        return node('span', value >= 1.5 ? 'mh-unusual' : '', value.toFixed(2) + '×');
      },
      tone({ stats }) {
        const value = stats?.[id];
        return typeof value !== 'number' ? 'muted' : id === 'ratio' ? null : value > 0 ? 'profit' : value < 0 ? 'loss' : 'muted';
      },
    };
  }
  function buildTable() {
    const table = createDataTable<Row>({
      rowKey: row => row.id,
      columns: [{ id: 'select', header: '选择', cell: checkbox },
        { id: 'symbol', header: '交易品种', cell: symbol, sort: row => row.entry.market.symbol }, ...order.map(column)],
      empty: () => node('div', 'mh-empty', rows.length ? '没有符合条件的品种' : '没有匹配的品种'),
    });
    host.replaceChildren(table.el);
    return table;
  }
  let table = buildTable();
  function setOrder(keys: ResearchField[]) {
    order = readColumns(keys);
    try { localStorage.setItem(storage, JSON.stringify(order)); } catch { /* session only */ }
    table.destroy();
    table = buildTable();
    buildPanel();
    render();
  }
  function buildPanel() {
    panel.replaceChildren();
    const move = (id: ResearchField, target: number) => {
      if (!deps.active() || panel.hidden || target < 0 || target >= order.length) return;
      const moved = order.filter(key => key !== id);
      moved.splice(target, 0, id);
      setOrder(moved);
      panel.querySelector<HTMLElement>('[data-field="' + id + '"] input')?.focus();
    };
    let dragged: ResearchField | undefined;
    for (const id of [...order, ...columnIds.filter(key => !order.includes(key))]) {
      const index = order.indexOf(id);
      const group = node('div');
      group.dataset.field = id;
      const field = node('label', '', researchColumns[id]);
      const check = node('input');
      check.type = 'checkbox';
      check.checked = index !== -1;
      check.disabled = check.checked && order.length === 1;
      check.onchange = () => {
        if (!deps.active() || panel.hidden || !panel.contains(check)) return;
        setOrder(check.checked ? [...order, id] : order.filter(key => key !== id));
        panel.querySelector<HTMLInputElement>('[data-field="' + id + '"] input')?.focus();
      };
      field.prepend(check);
      group.append(field);
      if (index !== -1) {
        group.draggable = true;
        group.ondragstart = event => { dragged = id; event.dataTransfer?.setData('text/plain', researchColumns[id]); };
        group.ondragover = event => { if (dragged) event.preventDefault(); };
        group.ondrop = event => {
          if (!dragged || !panel.contains(group)) return;
          event.preventDefault();
          move(dragged, index);
        };
        group.ondragend = () => { dragged = undefined; };
        for (const offset of [-1, 1]) {
          const arrow = node('button', '', offset < 0 ? '‹' : '›');
          arrow.setAttribute('aria-label', (offset < 0 ? '左移' : '右移') + researchColumns[id]);
          arrow.disabled = !order[index + offset];
          arrow.onclick = () => { if (panel.contains(arrow)) move(id, index + offset); };
          group.append(arrow);
        }
      }
      panel.append(group);
    }
  }
  buildPanel();

  function targets() { return rows; }

  function render() {
    if (!deps.active()) return;
    showFilters();
    // Undo only changes that are still in effect after an outside edit.
    if (undo) {
      const removing = undo.remove;
      undo.ids = undo.ids.filter(id => deps.favorites().has(id) !== removing);
      if (!undo.ids.length) undo = undefined;
    }
    const end = Math.max(0, ...rows.map(({ marketId }) => deps.history.get(marketId)?.at(-1)?.openMs ?? 0));
    const data: Row[] = rows.map(entry => {
      const bars = deps.history.get(entry.marketId);
      if (bars && samples.get(bars)?.end !== end) samples.set(bars, { end, stats: researchMetrics(bars, end) });
      return { entry, id: entry.marketId, stats: bars ? samples.get(bars)?.stats : undefined };
    });
    const matching = data.filter(({ stats }) => withinBounds(stats, ranges));
    const { n, median, counts } = distribution(matching.map(r => r.stats?.change));
    bandButtons.forEach(({ item, size }, i) => {
      const value = counts[i]!;
      size.textContent = String(value);
      item.setAttribute('aria-pressed', String(band === i));
      item.style.setProperty('--mh-fraction', (100 * value / (Math.max(...counts) || 1)) + '%');
      item.disabled = !value && band !== i;
    });
    const filtered = matching.filter(({ stats }) => band < 0 || bandOf(stats?.change) === band);
    if (target && !filtered.some(r => r.id === target?.marketId)) { target = undefined; menu.close(); }
    available = new Set(filtered.map(row => row.id));
    marked = new Set([...marked].filter(id => available.has(id)));
    const focus = document.activeElement;
    const restore = focus instanceof HTMLElement && host.contains(focus) && focus.dataset.id;
    table.setRows(filtered);
    if (restore) [...host.querySelectorAll<HTMLElement>('[data-id]')].find(item =>
      item.tagName === focus.tagName && item.dataset.id === restore)?.focus({ preventScroll: true });
    const up = counts.slice(4).reduce((sum, x) => sum + x, 0);
    const down = counts.slice(0, 3).reduce((sum, x) => sum + x, 0);
    count.textContent = '上涨 ' + up + ' · 平盘 ' + (n - up - down) + ' · 下跌 ' + down + ' · 中位数 ' + percent(median);
    const waiting = data.filter(row => !deps.history.has(row.id)).length;
    retry.el.hidden = !data.some(row => deps.history.get(row.id) === null);
    syncActions();
    const basket = equalWeightFiveDays(filtered.flatMap(row => row.stats ? [row.stats.daily] : []));
    const measured = filtered.filter(row => row.stats?.ratio != null);
    const anomalies = measured.filter(row => row.stats!.ratio! >= 1.5);
    const ranked = filtered.filter(row => row.stats?.change != null)
      .sort((a, b) => b.stats!.change! - a.stats!.change!);
    const tile = (label: string, value: string) => {
      const card = node('div');
      card.append(node('span', 'mh-note', label), node('strong', '', value));
      return card;
    };
    const equal = tile('5 日等权 · ' + basket.count + ' 个', '');
    tint(equal.querySelector('strong')!, basket.gain);
    const leader = (name: string, row?: Row) => {
      const card = tile(name, row?.entry.market.symbol ?? '—');
      if (row) {
        const figure = node('span');
        tint(figure, row.stats!.change);
        card.append(figure);
        card.title = marketLabel(row.entry);
      }
      return card;
    };
    brief.replaceChildren(equal, leader('涨幅最高', ranked[0]), leader('涨幅最低', ranked.at(-1)),
      tile('量比 ≥ 1.5×', measured.length ? anomalies.length + ' / ' + measured.length + ' 个' : '—'));
    note.textContent = '结果 ' + filtered.length + ' / ' + rows.length + ' 个 · ' +
      (waiting ? '日线加载中 ' + waiting + ' 个 · ' : '') +
      (end ? '截至 ' + new Date(end).toISOString().slice(0, 10) + ' UTC · ' : '') +
      '点击涨跌分布下钻，重复点击还原。量比按此前 20 日均量计算。仅统计已加载的有效样本。';
  }

  function clear() {
    menu.close();
    target = undefined;
    band = -1;
    bandButtons.forEach(({ size, item }) => { size.textContent = ''; item.style.removeProperty('--mh-fraction'); });
    rows = [];
    signature = anchor = '';
    marked.clear();
    available.clear();
    table.setRows([]);
    brief.replaceChildren();
    note.textContent = '';
    panel.hidden = true;
    fields.el.setAttribute('aria-expanded', 'false');
    undo = undefined;
    count.textContent = '';
    syncActions();
  }

  return {
    el, targets, render, clear,
    setRows(nextRows: Entry[]) {
      const key = JSON.stringify(nextRows.map(row => row.marketId));
      if (key !== signature) { signature = key; marked.clear(); }
      rows = nextRows;
      render();
    },
    destroy() { menu.destroy(); table.destroy(); controls.forEach(button => button.destroy()); },
  };
}
