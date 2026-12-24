import { createButton } from '@luxalgo/vela-ui/button';
import { createDataTable, type DataTableColumn } from '@luxalgo/vela-ui/data-table';
import { createSparkline } from '@luxalgo/vela-ui/sparkline';
import type { Bar, SymbolCatalogEntry as Entry } from '@tragent-janus/protocol';
import { marketLabel, maxComparisons, node, percent, tint } from './marketHubCompare';
import {
  columnIds, equalWeightFiveDays, readColumns, researchColumns, researchMetrics, researchPageSize, type ResearchField,
} from './marketHubModel';

interface ResearchDeps {
  favorites(): ReadonlySet<string>;
  update(next: Set<string>): void;
  compare(ids: string[]): void;
  inspect(entry: Entry): void;
  more(): void;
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
  let index = 0;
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
    input.oninput = render;
    return input;
  };
  const min = bound('最小值'), max = bound('最大值');
  const unit = node('span', 'mh-note');
  metric.onchange = () => { min.value = max.value = ''; render(); };
  const reset = action('清除筛选', () => { min.value = max.value = ''; render(); });
  const fields = action('列设置', () => {
    panel.hidden = !panel.hidden;
    fields.el.setAttribute('aria-expanded', String(!panel.hidden));
  }, 'outline');
  panel.hidden = true;
  const prev = action('上一页', () => { if (index > 0) { index--; deps.more(); } });
  const next = action('下一页', () => { if ((index + 1) * researchPageSize < rows.length) { index++; deps.more(); } });
  const count = node('span', 'mh-note');
  const retry = action('重试', deps.retry);
  top.append(metric, min, node('span', 'mh-note', '至'), max, unit, reset.el, fields.el, retry.el,
    node('span', 'mh-space'), prev.el, count, next.el);

  const selection = node('span', 'mh-note');
  const all = action('全选本页', () => {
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
  el.append(top, panel, brief, host, footer, note);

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
    all.setText(size && size === available.size ? '取消全选' : '全选本页');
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
      empty: () => node('div', 'mh-empty', rows.length ? '本页没有符合条件的品种' : '没有匹配的品种'),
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

  function targets() { return rows.slice(index * researchPageSize, (index + 1) * researchPageSize); }

  function render() {
    if (!deps.active()) return;
    const page = targets();
    // Undo only changes that are still in effect after an outside edit.
    if (undo) {
      const removing = undo.remove;
      undo.ids = undo.ids.filter(id => deps.favorites().has(id) !== removing);
      if (!undo.ids.length) undo = undefined;
    }
    const end = Math.max(0, ...page.map(({ marketId }) => deps.history.get(marketId)?.at(-1)?.openMs ?? 0));
    const data: Row[] = page.map(entry => {
      const bars = deps.history.get(entry.marketId);
      return { entry, id: entry.marketId, stats: bars ? researchMetrics(bars, end) : undefined };
    });
    const key = metric.value as Exclude<ResearchField, 'spark'>;
    const lower = min.valueAsNumber, upper = max.valueAsNumber;
    unit.textContent = key === 'ratio' ? '×' : '%';
    const filtered = data.filter(({ stats }) => {
      if (Number.isNaN(lower) && Number.isNaN(upper)) return true;
      const value = stats?.[key];
      return value != null && (Number.isNaN(lower) || value >= lower) && (Number.isNaN(upper) || value <= upper);
    });
    available = new Set(filtered.map(row => row.id));
    marked = new Set([...marked].filter(id => available.has(id)));
    const focus = document.activeElement;
    const restore = focus instanceof HTMLElement && host.contains(focus) && focus.dataset.id;
    table.setRows(filtered);
    if (restore) [...host.querySelectorAll<HTMLElement>('[data-id]')].find(item =>
      item.tagName === focus.tagName && item.dataset.id === restore)?.focus({ preventScroll: true });
    const pages = Math.max(1, Math.ceil(rows.length / researchPageSize));
    count.textContent = (index + 1) + ' / ' + pages;
    prev.setDisabled(!index);
    next.setDisabled(index + 1 >= pages);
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
    note.textContent = '本页 ' + filtered.length + ' / ' + page.length + ' 个 · ' +
      (waiting ? '日线加载中 ' + waiting + ' 个 · ' : '') +
      (end ? '截至 ' + new Date(end).toISOString().slice(0, 10) + ' UTC · ' : '') +
      '按页筛选、排序与汇总。量比为已收盘日成交量与此前 20 日均量之比。等权组合只计完整日线。';
  }

  function clear() {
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
      if (key !== signature) { signature = key; index = 0; marked.clear(); }
      rows = nextRows;
      render();
    },
    destroy() { table.destroy(); controls.forEach(button => button.destroy()); },
  };
}
