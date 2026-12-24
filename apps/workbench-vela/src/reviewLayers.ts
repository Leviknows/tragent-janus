import { kindToVelaType, serializedToDrawingIr, type VelaAdapter, type Vela } from '@tragent-janus/adapter-vela';
import { EditProposalSchema, ProposalSchema, type ChartQuestion, type DrawingIR, type Proposal } from '@tragent-janus/protocol';
import { targetOf } from './reviewContext';

export function proposalDrawing(q: ChartQuestion, value: unknown): DrawingIR {
  const item = ProposalSchema.parse(value);
  if (q.asOfMs !== null && item.anchors.some(p => p.timeMs > q.asOfMs!)) throw Error('标注超过回放截止时间');
  const now = Date.now();
  return {
    ...item, id: crypto.randomUUID(), visible: true, locked: false,
    style: { color: '#8b82ee', lineWidth: 2, lineStyle: 'dashed', fillColor: '#8b82ee', fillOpacity: 0.12 },
    meta: { private: false, author: 'agent', tag: 'review:' + q.questionId, untrustedText: true,
      createdAtMs: now, updatedAtMs: now, asOfMs: q.asOfMs },
  };
}

export function parseAssistantResponse(content: string) {
  let pineDraft: string | undefined;
  let proposals: Proposal[] | undefined;
  let edits: Array<ReturnType<typeof EditProposalSchema.parse>> | undefined;
  const message = content.replace(/```(pine(?:script)?|janus(?:-edits)?)[ \t]*\r?\n([\s\S]*?)```/gi, (block, type: string, body: string) => {
    if (type.toLowerCase() === 'janus-edits') {
      try { edits = EditProposalSchema.array().min(1).max(12).parse(JSON.parse(body)); } catch { return block; }
    } else if (type.toLowerCase() === 'janus') {
      try { proposals = ProposalSchema.array().max(24).parse(JSON.parse(body)); } catch { return block; }
    } else {
      if (!body.trim() || body.length > 32000) return block;
      pineDraft = body.trim();
    }
    return '';
  }).trim();
  return { message: message || '已生成草稿，请检查后决定是否采用。', pineDraft, proposals, edits };
}

// Draw a small price/time preview locally. Nothing touches the chart until approval.
function preview(q: Pick<ChartQuestion, 'recentBars'>, items: DrawingIR[]) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 280 112');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', '近期收盘价与标注示意');
  const points = q.recentBars.map(b => ({ timeMs: b.openMs, price: b.close }));
  const all = [...points, ...items.flatMap(d => d.anchors)];
  function axis(values: number[], width: number) {
    const min = Math.min(...values), range = Math.max(...values) - min;
    return (n: number) => 5 + (range ? width * ((n - min) / range) : width / 2);
  }
  const x = axis(all.map(p => p.timeMs), 270), y = axis(all.map(p => -p.price), 102);
  function path(d: string, color: string) {
    const el = document.createElementNS(ns, 'path');
    el.setAttribute('d', d);
    el.setAttribute('stroke', color);
    el.setAttribute('fill', 'none');
    el.setAttribute('stroke-width', '1.5');
    svg.append(el);
  }
  if (points.length) path('M' + points.map(p => x(p.timeMs) + ' ' + y(-p.price)).join(' L'), 'currentColor');
  for (const item of items) {
    const [a, b] = item.anchors;
    if (!a) continue;
    const u = x(a.timeMs), v = y(-a.price);
    const start = 'M' + u + ' ' + v;
    const end = b ? [x(b.timeMs), y(-b.price)] : [u, v];
    const d = item.kind === 'rectangle' ? start + ' H' + end[0] + ' V' + end[1] + ' H' + u + ' Z'
      : item.kind === 'horizontal_line' ? 'M0 ' + v + ' H280'
      : item.kind === 'vertical_line' ? 'M' + u + ' 0 V112'
      : b ? start + ' L' + end.join(' ') : start + ' m-3 0 h6 m-3 -3 v6';
    path(d, 'var(--janus-accent)');
  }
  return svg;
}

// Vela owns secondary drawings and can reuse IDs after a cell is reloaded.
// Keep only the handles created in this cell, scoped to its current document.
const layers = new WeakMap<Vela, Map<string, {target: string; item: DrawingIR; created: number}>>();
export function secondaryLayers(chart: Vela, target: string) {
  const entries = layers.get(chart);
  if (!entries?.size) return [];
  const result: DrawingIR[] = [];
  for (const d of chart.drawings.all()) {
    const link = entries.get(d.id);
    if (!link || link.target !== target || link.created !== d.createdAt) continue;
    const item = serializedToDrawingIr(d, link.item);
    item.meta = link.item.meta;
    result.push(item);
  }
  return result;
}

export function layerPanel(
  adapter: VelaAdapter, question: Pick<ChartQuestion, 'target'|'questionId'|'expiresAt'> & Partial<Pick<ChartQuestion,'recentBars'>>, items: DrawingIR[], notify: (msg: string) => void,
  stillValid?: () => boolean,
) {
  const host = document.createElement('section');
  host.className = 'jr-layer';
  const row = document.createElement('div');
  row.className = 'jr-row';
  const labels: Record<string, string> = { trend_line: '趋势线', ray: '射线', horizontal_line: '水平线',
    vertical_line: '垂直线', text: '注释', rectangle: '矩形' };
  const chart = targetOf(adapter).chart;
  const secondary = layers.get(chart) ?? new Map();
  if (!layers.has(chart)) layers.set(chart, secondary);
  if (question.recentBars) host.append(preview({ recentBars: question.recentBars }, items));
  host.dataset.group = question.questionId;
  for (const item of items) {
    const text = document.createElement('div');
    text.textContent = [labels[item.kind], item.text, ...item.anchors.map(p =>
      (Math.abs(p.timeMs) <= 8640000000000000 ? new Date(p.timeMs).toISOString().slice(0,16) : '—') + ' UTC · ' + p.price)].filter(Boolean).join('\n');
    host.append(text);
  }
  const title = document.createElement('strong');
  host.prepend(title);
  host.append(row);
  const ids: string[] = stillValid ? [] : items.map(d => d.id);
  let hidden = items.every(d => !d.visible);
  function action(label: string, handle: (main: boolean) => void) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    row.append(b);
    b.onclick = () => {
      try {
        if (!b.isConnected || !row.contains(b)) return;
        const at = targetOf(adapter);
        if (at.target !== question.target || chart !== at.chart) throw Error('请返回原图格');
        handle(at.main);
      } catch (e) { notify(e instanceof Error ? e.message : '图层操作失败'); }
    };
  }
  function remove(main: boolean) {
    for (const id of ids.splice(0)) {
      if (!owns(id, main)) continue;
      if (!main) { chart.drawings.remove(id); secondary.delete(id); }
      else adapter.removeDrawing(id);
    }
  }
  function owns(id: string, main: boolean) {
    const drawings = main ? adapter.getDrawings() : secondaryLayers(chart, question.target!);
    return drawings.some(d => d.id === id && d.meta.author === 'agent' &&
      d.meta.tag === 'review:' + question.questionId && !d.meta.private);
  }
  function paint() {
    row.replaceChildren();
    title.textContent = (ids.length ? '分析图层' : '标注预览') + ' · ' + items.length;
    if (!ids.length) {
      if (!stillValid) { host.remove(); return; }
      action('接受标注', main => {
        if (!stillValid() || Date.now() >= (question.expiresAt ?? 0)) throw Error('引用已失效，请重新提问');
        try {
          for (const item of items) {
            if (main) ids.push(adapter.addDrawing(item, 'agent'));
            else {
              const added = chart.drawings.add(kindToVelaType(item.kind), {
                anchors: item.anchors.map(a => ({ time: a.timeMs, price: a.price })),
                style: { lineColor: item.style.color, lineStyle: 'dashed' },
                text: item.text ? { value: item.text, size: 'normal', hAlign: 'left', vAlign: 'top' } : undefined,
              });
              if (!added) throw Error('当前图格无法绘制');
              secondary.set(added.id, {target: question.target!, created: added.createdAt, item: {...item, id: added.id}});
              ids.push(added.id);
            }
          }
        } catch (err) { remove(main); throw err; }
        hidden = false;
        paint();
      });
      action('拒绝', () => host.remove());
    } else {
      action(hidden ? '显示' : '隐藏', main => {
        for (const id of ids) {
          if (!owns(id, main)) continue;
          if (!main) chart.drawings.show(id, hidden);
          else adapter.updateDrawing(id, { visible: hidden });
        }
        hidden = !hidden;
        paint();
      });
      action('转为我的画线', main => {
        for (const id of ids) {
          if (!owns(id, main)) continue;
          if (!main) { chart.drawings.show(id, true); secondary.delete(id); }
          else adapter.updateDrawing(id, { visible: true, meta: { author: 'owner', tag: undefined } });
        }
        row.replaceChildren();
        title.textContent = '已转为个人画线';
      });
      action('撤销本轮', main => { remove(main); paint(); });
    }
  }
  paint();
  return host;
}
