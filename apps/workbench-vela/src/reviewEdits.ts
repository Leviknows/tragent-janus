import type { VelaAdapter } from '@tragent-janus/adapter-vela';
import {
  DrawingIRSchema, EditProposalSchema, filterDrawingsForReplay, formatMarketId,
  type ChartQuestion, type ChartReply, type DrawingIR, type DrawingPatch,
} from '@tragent-janus/protocol';
import { targetOf } from './reviewContext';

type Edits = NonNullable<ChartReply['edits']>;
const kinds: Record<DrawingIR['kind'], string> = {
  trend_line: '趋势线', horizontal_line: '水平线', horizontal_ray: '水平射线', vertical_line: '垂直线',
  ray: '射线', extended_line: '延长线', parallel_channel: '平行通道', rectangle: '矩形',
  fib_retracement: '斐波那契回撤', fib_extension: '斐波那契扩展', text: '文字', callout: '标注',
  price_range: '价格范围', date_range: '日期范围', risk_reward: '风险收益', custom: '自定义画线',
};

function points(anchors: DrawingIR['anchors']) {
  return anchors.map(({ timeMs, price }) => {
    const time = new Date(timeMs);
    return (Number.isFinite(time.getTime()) ? time.toISOString().replace('T', ' ').replace('Z', ' UTC') : String(timeMs)) + ' · ' + price;
  }).join(' / ');
}

function describe(item: DrawingIR, edit: Edits[number]) {
  const lines = [kinds[item.kind] + ' · ' + item.id];
  lines.push('原位置 ' + points(item.anchors));
  if (edit.anchors) lines.push('新位置 ' + points(edit.anchors));
  if (item.text !== undefined || edit.text !== undefined) lines.push('原文字 ' + JSON.stringify(item.text ?? ''));
  if (edit.text !== undefined) lines.push('新文字 ' + JSON.stringify(edit.text));
  return lines;
}

// Compare the whole IR, including provenance, options and revision. Detach both
// snapshots so that later in-place edits cannot rewrite the approval baseline.
function snapshot(item: DrawingIR) {
  return structuredClone(DrawingIRSchema.parse(item));
}

function matches(current: DrawingIR | undefined, expected: DrawingIR) {
  return !!current && JSON.stringify(DrawingIRSchema.parse(current)) === JSON.stringify(expected);
}

export function prepareEdit(adapter: VelaAdapter, question: ChartQuestion, raw: Edits[number]) {
  const parsed = EditProposalSchema.safeParse(raw);
  if (!parsed.success) throw Error('修改建议格式无效');
  const edit = parsed.data;
  const { id } = edit;
  const { target, asOfMs, expiresAt, timeframe } = question;
  const market = formatMarketId(question.market);
  const refs = [...(question.references ?? []), ...(question.reference ? [question.reference] : [])]
    .filter(ref => ref.id === id);
  if (!refs.length) throw Error('仅可修改本轮明确引用的画线');
  const original = snapshot(refs[0]!);
  if (!refs.every(ref => matches(ref, original)) || original.meta.author !== 'owner' ||
      !original.visible || original.meta.private || original.locked ||
      (original.paneId && original.paneId !== 'price') || !filterDrawingsForReplay([original], asOfMs).length) {
    throw Error('仅支持主图上本人公开、可见且未锁定的画线');
  }
  if (edit.anchors && (edit.anchors.length !== original.anchors.length ||
      edit.anchors.some(point => asOfMs != null && point.timeMs > asOfMs))) {
    throw Error('锚点数量不符或超出回放截止时间');
  }
  const chart = adapter.getChart();
  function checkTarget() {
    const now = targetOf(adapter);
    if (!target || !now.main || now.chart !== chart || now.target !== target || now.asOfMs !== asOfMs ||
        now.timeframe !== timeframe || formatMarketId(now.market) !== market) throw Error('请返回原主图、周期和回放时间');
    return adapter.getDrawings().find(d => d.id === id);
  }
  function verify() {
    if (!expiresAt || !Number.isSafeInteger(expiresAt) || Date.now() >= expiresAt) throw Error('建议已过期，请重新提问');
    if (!matches(checkTarget(), original)) throw Error('画线已更改或不可用，请重新引用');
  }
  verify();

  // The anchors may be old even when the analysis depends on much later bars.
  const forward: DrawingPatch = { meta: { asOfMs: asOfMs ?? Date.now() } };
  const reverse: DrawingPatch = { meta: { asOfMs: original.meta.asOfMs } };
  if (edit.anchors) {
    forward.anchors = edit.anchors;
    reverse.anchors = original.anchors;
  }
  if (edit.text !== undefined) {
    forward.text = edit.text;
    forward.meta = { ...forward.meta, untrustedText: true };
    // The Vela adapter treats undefined as 'leave the label unchanged'.
    reverse.text = original.text ?? '';
    reverse.meta = { ...reverse.meta, untrustedText: original.meta.untrustedText };
  }
  let applied = false;
  function apply() {
    if (applied) throw Error('此建议已处理');
    verify();
    applied = true;
    const deleting = edit.action === 'remove';
    if (!(deleting ? adapter.removeDrawing(id) : adapter.updateDrawing(id, forward))) throw Error('画线未更改');
    const current = checkTarget();
    // A synchronous listener might also mutate the drawing. Only remember the
    // exact result of our patch, never an unrelated state as the undo baseline.
    const expected: DrawingIR = {
      ...original, ...(edit.anchors && { anchors: edit.anchors }), ...(edit.text !== undefined && { text: edit.text }),
      meta: { ...original.meta, ...forward.meta, updatedAtMs: current?.meta.updatedAtMs ?? original.meta.updatedAtMs },
    };
    if (deleting ? current : !matches(current, snapshot(expected))) throw Error('画线再次变化，请在主图检查');
    const after = current && snapshot(current);
    let restored = false;
    return () => {
      if (restored) throw Error('已恢复');
      const latest = checkTarget();
      if (after ? !matches(latest, after) : !!latest) throw Error('画线已再次修改，无法覆盖后续操作');
      restored = true;
      // addDrawing refuses duplicate IDs even for replay-hidden drawings.
      if (after ? !adapter.updateDrawing(id, reverse) : adapter.addDrawing(original, 'owner') !== id) {
        throw Error('无法恢复画线');
      }
    };
  }
  return { lines: describe(original, edit), apply };
}

export function editPanel(adapter: VelaAdapter, question: ChartQuestion, edits: Edits, notify: (msg: string) => void): HTMLElement {
  const host = document.createElement('div');
  for (const edit of edits) {
    const card = document.createElement('section');
    card.className = 'jr-layer';
    const title = document.createElement('strong');
    const row = document.createElement('div');
    row.className = 'jr-row';
    host.append(card);
    card.append(title);
    function action(label: string, handler: () => void) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = label;
      button.onclick = () => {
        if (!card.isConnected || !card.contains(button)) return;
        try { handler(); } catch (error) { notify(error instanceof Error ? error.message : '画线操作失败'); }
      };
      row.append(button);
    }
    try {
      const plan = prepareEdit(adapter, question, edit);
      const removing = edit.action === 'remove';
      title.textContent = removing ? '建议删除我的画线' : '建议修改我的画线';
      for (const line of plan.lines) {
        const description = document.createElement('div');
        description.textContent = line;
        card.append(description);
      }
      card.append(row);
      action(removing ? '确认删除' : '确认修改', () => {
        const restore = plan.apply();
        row.replaceChildren();
        title.textContent = removing ? '已删除' : '已修改';
        action('恢复原画线', () => {
          restore();
          row.replaceChildren();
          title.textContent = '已恢复原画线';
        });
      });
      action('拒绝', () => { card.replaceChildren(title); title.textContent = '已拒绝建议'; });
    } catch (error) {
      title.textContent = error instanceof Error ? error.message : '建议不可用';
    }
  }
  return host;
}
