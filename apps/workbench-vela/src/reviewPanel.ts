import type { VelaAdapter } from '@tragent-janus/adapter-vela';
import { formatMarketId, type ChartQuestion } from '@tragent-janus/protocol';
import { ChartReview, reviewFrame, checkedAttachment } from './chartReview';
import './reviewPanel.css';

function node<K extends keyof HTMLElementTagNameMap>(tag: K, text = '', cls = '') {
  const elem = document.createElement(tag);
  elem.className = cls;
  elem.textContent = text;
  return elem;
}

export function createReviewPanel(deps: {
  host: HTMLElement; adapter: VelaAdapter; connection(): 'offline' | 'preview' | 'paired'; notify(text: string): void;
  share(): ChartQuestion['pine']; stageDraft(source: string): void; openEditor(): void;
}) {
  const { adapter, notify } = deps;
  const frame = () => reviewFrame(adapter.getViewportSnapshot(), adapter.getDisplayedBars());
  const review = new ChartReview(frame);
  const root = node('section', '', 'jr-panel');
  const log = node('div', '', 'jr-log');
  log.setAttribute('role', 'log');
  const status = node('div', '', 'jr-status');
  status.setAttribute('role', 'status');
  const draft = node('textarea');
  draft.maxLength = 4000;
  draft.rows = 3;
  draft.placeholder = '询问当前主图，或在画线上选择「问 AI」';
  draft.setAttribute('aria-label', '图表问题');
  const quick = node('div', '', 'jr-row');
  const tools = node('div', '', 'jr-row');
  const reference = node('div', '', 'jr-reference');
  const image = node('img');
  image.alt = '待分享的公开主图截图';
  const code = node('details');
  const source = node('pre');
  const codeLabel = node('summary');
  code.append(codeLabel, source);
  let attachedVersion: string | undefined;
  let shared: ChartQuestion['pine'];
  const actions = node('div', '', 'jr-row');
  const hint = node('p', '', 'jr-hint');
  function button(text: string, run: () => unknown) {
    const btn = node('button', text);
    btn.type = 'button';
    btn.onclick = async () => {
      try { await run(); }
      catch (error) { notify(error instanceof Error ? error.message : '操作未完成'); }
      finally { refresh(); }
    };
    return btn;
  }
  for (const [label, prompt] of [
    ['结构', '分析这张图的趋势、关键拐点和成交量变化。'],
    ['关键位', '结合公开画线找出支撑和阻力，标注确认与失效的位置。'],
    ['复盘', '仅根据当前截止时间前的行情复盘，说明依据与不确定性。'],
    ['写 Pine', '请为这张图编写 Pine Script v6 指标，通过 pineDraft 返回源码。需求是'],
  ] as const) {
    quick.append(button(label, () => {
      if (!draft.value.trim()) draft.value = prompt;
      draft.focus();
    }));
  }
  const attach = button('附截图', async () => {
    const job = review.attach(() => adapter.captureImage('png', 1, true));
    refresh();
    await job;
  });
  const script = button('附 Pine', () => {
    if (shared) shared = undefined;
    else {
      shared = deps.share();
      attachedVersion = adapter.getCurrentSnapshot()?.meta.snapshotVersion;
      if (!shared) notify('请先在 Pine 编辑器中准备脚本');
    }
  });
  const publish = button('发布给 MCP', () => {
    if (deps.connection() !== 'paired') return notify('请先连接 AI 客户端启动的本机桥');
    if (shared) {
      const checked = checkedAttachment(shared, deps.share(), attachedVersion,
        review.frozenVersion ?? adapter.getCurrentSnapshot()?.meta.snapshotVersion);
      if (!checked) {
        shared = undefined;
        return notify('脚本已更改，请确认后重新附加');
      }
      if (shared.result && !checked.result) {
        shared = checked;
        return notify('运行摘要已过期，请确认仅分享源码后再次发布');
      }
    }
    review.publish(draft.value, shared);
    draft.value = '';
  });
  const withdraw = button('撤回', () => {
    draft.value = review.published?.prompt ?? '';
    reset();
  });
  const copy = button('复制请求', async () => {
    const { question } = review.read();
    if (!question) return;
    await navigator.clipboard.writeText('请调用 get_chart_question 读取我在 Vela 发布的问题 ' +
      question.questionId + '。仅在 ID 匹配时分析，并用 reply_to_chart_question 直接回复到图表。');
    notify('已复制，请粘贴到已配对的 AI 客户端');
  });
  const clear = button('清空记录', () => log.replaceChildren());
  function reset() {
    review.reset();
    shared = undefined;
    code.open = false;
  }
  function refresh() {
    if (!review.refresh()) {
      reset();
      notify('图表或画线已变化，引用与待答问题已撤回');
    }
    const q = review.published;
    const item = review.referenceId ? adapter.getDrawings().find(d => d.id === review.referenceId) : undefined;
    reference.replaceChildren();
    if (item) {
      const text = [item.text || item.engineType || item.kind, item.anchors.map(a => a.price).join(' → ')].join(' · ');
      reference.append(node('span', text));
      if (!q) reference.append(button('移除引用', () => review.reference()));
    }
    reference.hidden = !item;
    if (!item) draft.placeholder = '询问当前主图，或在画线上选择「问 AI」';
    image.hidden = !review.screenshot;
    if (!review.screenshot) image.removeAttribute('src');
    else if (image.getAttribute('src') !== review.screenshot) image.src = review.screenshot;
    code.hidden = !shared;
    codeLabel.textContent = shared?.result ? '将分享 Pine 源码和本地运行摘要' : '将分享 Pine 源码';
    source.textContent = [shared?.source, shared?.result].filter(Boolean).join('\n');
    attach.textContent = review.screenshot ? '移除截图' : '附截图';
    script.textContent = shared ? '移除 Pine' : '附 Pine';
    attach.disabled = publish.disabled = review.busy;
    publish.disabled ||= deps.connection() !== 'paired' || !draft.value.trim();
    publish.hidden = draft.hidden = quick.hidden = tools.hidden = !!q;
    copy.hidden = withdraw.hidden = !q;
    clear.hidden = !log.childElementCount;
    status.textContent = q ? '等待 AI 回复 · ' + formatMarketId(q.market) + ' · ' + q.timeframe +
      ' · ' + q.snapshotVersion.slice(0, 8) + '\n' + q.prompt : '';
    status.hidden = !q;
    hint.textContent = q ? '复制请求到配对的 AI 客户端。撤回后将拒绝新读取和迟到的回复。' :
      deps.connection() === 'paired' ? '发布时共享主图最近 60 根 K 线、画线引用和所附内容。截图会隐藏私密画线。' :
      deps.connection() === 'preview' ? '当前为独立预览。用 pnpm workbench:vela:dev 启动工作台，再打开 AI 客户端的 MCP 配对链接即可提问。' :
      '连接 AI 客户端启动的 MCP 本机桥后可发布。草稿仅保留在本页。';
  }
  draft.oninput = () => { publish.disabled = !draft.value.trim() || deps.connection() !== 'paired' || review.busy; };
  draft.onkeydown = e => {
    if (!e.isComposing && e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); publish.click(); }
  };
  const header = node('div', '', 'jr-row');
  header.append(node('h2', '图表问答'), clear);
  tools.append(attach, script, button('Pine 编辑器', deps.openEditor));
  actions.append(publish, copy, withdraw);
  publish.className = copy.className = 'jr-primary';
  root.append(header, log, status, reference, image, code, quick, draft, tools, actions, hint);
  deps.host.prepend(root);
  refresh();
  return {
    refresh,
    reset() { reset(); log.replaceChildren(); refresh(); },
    ask(id: string) {
      try {
        review.reference(id);
        refresh();
        draft.placeholder = '这条画线的依据和失效条件是什么？';
        draft.focus();
      } catch (error) { notify((error as Error).message); }
    },
    read() {
      refresh();
      return review.read();
    },
    reply(input: unknown) {
      const { question, reply } = review.answer(input);
      shared = undefined;
      const turn = node('article');
      turn.append(node('small', question.market.symbol + ' · ' + question.timeframe + ' · ' + question.snapshotVersion.slice(0, 8)),
        node('div', question.prompt, 'jr-question'), node('div', reply.message));
      const pine = reply.pineDraft;
      if (pine) {
        const preview = node('details');
        preview.append(node('summary', '查看 AI 脚本草稿'), node('pre', pine),
          button('送入编辑器', () => deps.stageDraft(pine)));
        turn.append(preview);
      }
      log.append(turn);
      if (log.childElementCount > 12) log.firstElementChild?.remove();
      refresh();
      log.scrollTop = log.scrollHeight;
      notify('已收到图表回复');
      return { delivered: true, questionId: question.questionId };
    },
  };
}
