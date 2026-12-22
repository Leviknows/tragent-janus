import type { TradeCanvasAdapter } from '@tragent-janus/adapter-tradecanvas';
import type { DrawingIR, GetMarketAnalysisResponse } from '@tragent-janus/protocol';

export const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const kindLabels: Record<DrawingIR['kind'], string> = {
  trend_line: '趋势线', horizontal_line: '水平线', horizontal_ray: '水平射线',
  vertical_line: '垂直线', ray: '射线', extended_line: '延长线',
  parallel_channel: '平行通道', rectangle: '矩形', fib_retracement: '斐波那契回撤',
  fib_extension: '斐波那契扩展', text: '文本', callout: '标注',
  price_range: '价格区间', date_range: '时间区间', risk_reward: '盈亏比', custom: '图形',
};
const authorLabels: Record<DrawingIR['meta']['author'], string> = {
  owner: '本人', agent: 'Agent', mcp: 'MCP',
};

function makeIconSvg(paths: string[]): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 20 20');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of paths) {
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

export function renderDrawingList(adapter: TradeCanvasAdapter) {
  const drawings = adapter.getDrawings();
  const privateCount = drawings.filter(d => d.meta.private).length;
  el('public-count').textContent = String(drawings.length - privateCount);
  el('private-count').textContent = String(privateCount);
  el('private-export').hidden = !privateCount && !adapter.getReplayState().active;
  const list = el('drawing-list');
  const empty = el('drawing-empty');
  list.replaceChildren();
  empty.hidden = drawings.length > 0;

  for (const drawing of drawings) {
    const li = document.createElement('li');
    li.className = 'drawing-row';

    const main = document.createElement('div');
    main.className = 'drawing-main';

    const title = document.createElement('div');
    title.className = 'drawing-title';
    const baseName = kindLabels[drawing.kind];
    title.textContent = drawing.text?.trim() ? `${baseName} · ${drawing.text.trim()}` : baseName;
    title.title = title.textContent;

    const meta = document.createElement('div');
    meta.className = 'drawing-meta';

    const authorBadge = document.createElement('span');
    authorBadge.className = `badge badge-${drawing.meta.author}`;
    authorBadge.textContent = authorLabels[drawing.meta.author];
    meta.append(authorBadge);

    if (drawing.meta.private) {
      const priv = document.createElement('span');
      priv.className = 'badge badge-private';
      priv.textContent = '私密';
      meta.append(priv);
    }

    if (drawing.meta.tag) {
      const tag = document.createElement('span');
      tag.className = 'badge';
      tag.textContent = drawing.meta.tag;
      meta.append(tag);
    }

    main.append(title, meta);

    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'row-btn';
    toggleBtn.setAttribute('aria-label', drawing.meta.private ? '设为公开' : '设为私密');
    toggleBtn.title = drawing.meta.private ? '设为公开（对 AI 可见）' : '设为私密（仅本人可见）';
    toggleBtn.append(
      makeIconSvg(
        drawing.meta.private
          ? ['M4 9h12v8H4z', 'M7 9V6a3 3 0 0 1 6 0v3']
          : ['M4 9h12v8H4z', 'M7 9V6a3 3 0 0 1 5.6-1.5'],
      ),
    );
    toggleBtn.onclick = () => {
      adapter.updateDrawing(drawing.id, { meta: { private: !drawing.meta.private } });
    };

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'row-btn';
    removeBtn.setAttribute('aria-label', '删除绘图');
    removeBtn.title = '删除绘图';
    removeBtn.append(makeIconSvg(['M5 6h10', 'M8 6V4h4v2', 'M7 6v10h6V6']));
    removeBtn.onclick = () => {
      adapter.removeDrawing(drawing.id);
    };

    li.append(main, toggleBtn, removeBtn);
    list.append(li);
  }
}

const price = new Intl.NumberFormat('zh-CN', { maximumSignificantDigits: 7 });
const direction = (value: string) => value === 'neutral' ? '中性'
  : value === 'bullish' || value === 'up' ? '看涨' : '看跌';

export function renderAnalysis(analysis: GetMarketAnalysisResponse | null, message = '') {
  const host = el('analysis-summary');
  host.replaceChildren();
  if (!analysis) {
    const note = document.createElement('p');
    note.className = 'muted-note';
    note.textContent = message;
    host.append(note);
    return;
  }

  function row<T>(label: string, hits: T[] = [], time: (hit: T) => number, detail: (hit: T) => string) {
    const item = document.createElement('div');
    item.className = 'analysis-row';
    const badge = document.createElement('span');
    badge.className = 'badge';
    badge.textContent = `${label} · ${hits.length}`;
    const latest = document.createElement('span');
    if (hits.length) {
      const hit = hits.reduce((a, b) => time(a) > time(b) ? a : b);
      latest.textContent = detail(hit);
      latest.title = new Date(time(hit)).toISOString();
    } else latest.textContent = '暂无';
    item.append(badge, latest);
    host.append(item);
  }
  row('形态', analysis.candlePatterns, h => h.openMs, h => `${h.name} · ${direction(h.direction)}`);
  row('FVG', analysis.fairValueGaps, h => h.formedOpenMs,
    h => `${direction(h.direction)} · ${h.open ? '未回补' : '已回补'}`);
  row('OB', analysis.orderBlocks, h => h.formedOpenMs,
    h => `${direction(h.kind)} · ${h.active ? '有效' : '已突破'}`);
  row('背离', analysis.divergences, h => h.confirmedOpenMs,
    h => `${h.hidden ? '隐藏' : '常规'} · ${direction(h.kind)}`);
  row('SVP', analysis.sessionVolumeProfiles, h => h.endOpenMs, h => `POC ${price.format(h.poc)}`);
}
