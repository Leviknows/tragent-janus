import type { VelaAdapter } from '@tragent-janus/adapter-vela';
import {
  ChartReplySchema, JanusServiceError, DrawingIRSchema, TimeframeSchema, type ChartQuestion, type ChartReply,
  type DrawingIR, type TurnState,
} from '@tragent-janus/protocol';
import { kindLabels } from './sidePanels';
import { editPanel } from './reviewEdits';
import { ChartReview, checkedAttachment } from './chartReview';
import { reviewContext } from './reviewContext';
import { layerPanel, parseAssistantResponse, proposalDrawing } from './reviewLayers';
import { conversations, type ConversationTurn } from './conversations';
import type { BridgeClient } from './bridgeClient';
import './reviewPanel.css';

function node<K extends keyof HTMLElementTagNameMap>(tag: K, text = '', cls = '') {
  const elem = document.createElement(tag);
  elem.className = cls;
  elem.textContent = text;
  return elem;
}
function select(label: string, items: string[][]) {
  const el = node('select');
  el.setAttribute('aria-label', label);
  for (const [id, text] of items) el.add(new Option(text, id));
  return el;
}
function toggle(label: string, parent: HTMLElement) {
  const field = node('input');
  field.type = 'checkbox';
  const wrap = node('label');
  wrap.append(field, label);
  parent.append(wrap);
  return field;
}

export function createReviewPanel(deps: {
  host: HTMLElement; adapter: VelaAdapter; connection(): 'offline' | 'preview' | 'paired'; notify(text: string): void;
  bridge: BridgeClient; record(q: ChartQuestion, r: ChartReply): void;
  share(): ChartQuestion['pine']; stageDraft(source: string): void; openEditor(): void;
}) {
  const { adapter, notify, bridge } = deps;
  const ctx = reviewContext(adapter, bridge);
  const review = new ChartReview(ctx.frame);
  const sessions = conversations(notify);
  const root = node('section', '', 'jr-panel');
  const row = () => node('div', '', 'jr-row');
  const header = row(), quick = row(), tools = row(), actions = row(), reference = row();
  const log = node('div', '', 'jr-log');
  const savedLayers = node('details');
  let layerSignature = '';
  function refreshLayers(main: boolean) {
    const visible = new Set([...log.querySelectorAll<HTMLElement>('[data-group]')].map(el => el.dataset.group));
    const groups = new Map<string, DrawingIR[]>();
    for (const d of main ? adapter.getDrawings() : adapter.getSecondaryDrawings()) {
      if (d.meta.author !== 'agent' || d.meta.private || !d.meta.tag?.startsWith('review:')) continue;
      const id = d.meta.tag.slice(7);
      if (visible.has(id)) continue;
      if (!groups.has(id)) groups.set(id, []);
      groups.get(id)!.push(d);
    }
    const signature = JSON.stringify([activeKey, ...groups]);
    if (signature === layerSignature) return;
    layerSignature = signature;
    savedLayers.hidden = !groups.size;
    savedLayers.replaceChildren(node('summary', '其他分析图层 · ' + groups.size));
    for (const [id, items] of groups) {
      const panel = layerPanel(adapter, { questionId: id, target: activeKey }, items, notify);
      panel.prepend(node('small', new Date(items[0]!.meta.createdAtMs).toLocaleString() + ' · ' + id.slice(0,8)));
      panel.append(button('查看对话', () => {
        const session = sessions.locate(activeKey, id);
        if (!session) return notify('本机没有保留这次对话');
        if (review.published || loading) return notify('请先结束当前问题');
        restore(session);
        [...log.children].find(n => (n as HTMLElement).dataset.turn === id)?.scrollIntoView({ block: 'nearest' });
      }));
      // A secondary group can be removed or adopted without a primary drawing event.
      panel.addEventListener('click', refresh);
      savedLayers.append(panel);
    }
  }
  log.setAttribute('role', 'log');
  const status = node('div', '', 'jr-status');
  status.setAttribute('role', 'status');
  const hint = node('p', '', 'jr-hint');
  const draft = node('textarea');
  draft.maxLength = 4000;
  draft.rows = 3;
  draft.placeholder = '询问当前图格，或在画线上选择「问 AI」';
  draft.setAttribute('aria-label', '图表问题');
  const image = node('img');
  image.alt = '待分享截图';
  const code = node('details'), source = node('pre'), codeLabel = node('summary');
  code.append(codeLabel, source);
  const options = node('details');
  const optionHead = node('summary', '上下文与会话');
  const provider = select('AI 客户端', [['','MCP 客户端']]);
  const history = select('恢复会话', []);
  const range = select('行情范围', [['recent','最近 60 根'], ['visible','附可见区间'], ['pick','选取起止 K 线']]);
  const picking = node('small');
  const checks = row(), periods = row();
  const frames = TimeframeSchema.options.map(tf => [tf, toggle(tf, periods)] as const);
  const orderflow = toggle('盘口与足迹', checks);
  const carry = toggle('附最近 6 轮文字', checks);
  const save = toggle('在本机保留对话', checks);
  save.checked = sessions.saved;
  save.onchange = () => { sessions.save(save.checked); save.checked = sessions.saved; };
  const cfg = node('fieldset');
  const contextInfo = node('small');
  const current = node('small');
  const providerRow = row();
  let attachedVersion: string | undefined;
  let shared: ChartQuestion['pine'];
  let localId = '', activeKey = '', stream = '', lock = false, version = 0, loading = false;
  let activity: string[] = [];
  let proposals: DrawingIR[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopWatching: (() => void)[] = [];
  let watched: unknown, activeChart: unknown;
  let stopChart: (() => void) | undefined;
  const report = (error: unknown) => notify(error instanceof Error ? error.message : '操作未完成');
  function button(label: string, run: () => unknown) {
    const b = node('button', label);
    b.type = 'button';
    b.onclick = async () => {
      try { await run(); } catch (e) { report(e); }
      finally { refresh(); }
    };
    return b;
  }
  function stop() {
    if (localId) void bridge.rpc('assistant_stop', {}).catch(() => {});
    localId = stream = '';
    version++;
    clearTimeout(timer);
    loading = false;
    proposals = [];
    shared = undefined;
    source.textContent = '';
    code.open = false;
    review.reset();
    ctx.reset();
    range.value = 'recent';
    picking.textContent = '';
  }
  function withdraw() {
    draft.value = review.published?.prompt ?? draft.value;
    stop();
  }
  function prefill(text: string, withSource = false) {
    if (loading || review.published) return notify('请先停止或撤回当前问题');
    if (draft.value && draft.value !== text && !confirm('替换未发送的问题？')) return;
    draft.value = text.slice(0, 4000);
    if (withSource) attachPine();
    refresh();
    draft.focus();
  }
  function article(item: ConversationTurn) {
    const el = node('article');
    el.dataset.turn = item.id;
    el.append(node('small', item.role + ' · ' + item.version.slice(0, 8)), node('div', item.prompt, 'jr-question'),
      node('div', item.answer));
    if (item.activity.length) {
      const audit = node('details');
      audit.append(node('summary', '操作记录'), node('small', item.activity.join('\n')));
      el.append(audit);
    }
    el.append(button('重新提问', () => prefill(item.prompt)));
    log.append(el);
    if (log.childElementCount > 30) log.firstElementChild?.remove();
    return el;
  }
  function updateHistory() {
    history.replaceChildren(new Option('新会话', 'new'));
    for (const [id,title] of sessions.options(activeKey)) history.add(new Option(title, id));
    history.value = sessions.selected ?? 'new';
  }
  function restore(id?: string) {
    log.replaceChildren();
    for (const item of sessions.choose(activeKey, id)) article(item);
    updateHistory();
    log.scrollTop = log.scrollHeight;
    carry.checked = false;
  }
  history.onchange = () => { restore(history.value); refresh(); };
  const clear = button('清空记录', () => { sessions.clear(); restore('new'); });
  const settings = row();
  settings.append(history, clear);
  const release = button('恢复 MCP 直接操作', async () => {
    if (review.published || !confirm('请先确认旧任务已结束。恢复后，外部客户端可以直接向当前主图添加标注或切换品种。')) return;
    await bridge.rpc('release_review', {});
    lock = false;
  });
  release.hidden = true;
  cfg.append(settings, range, picking, node('small', '附加周期 · 每个周期最多 120 根'), periods, checks, contextInfo);
  options.append(optionHead, cfg);
  providerRow.append(provider, button('新会话', () => {
    if (review.published || loading) return;
    stop(); restore('new'); draft.value = '';
  }));
  range.onchange = () => {
    try {
      picking.textContent = '';
      ctx.select(range.value, text => { picking.textContent = text; notify(text); });
    } catch (e) { report(e); }
  };
  provider.onchange = () => { carry.checked = false; refresh(); };
  async function connect() {
    lock = await bridge.rpc('review_status', {}).catch(() => false) === true;
    const choices = await bridge.rpc('assistant_list', {}).catch(() => []);
    provider.replaceChildren(new Option('MCP 客户端', ''));
    if (Array.isArray(choices)) for (const name of choices) {
      if (typeof name === 'string') provider.add(new Option(name, name));
    }
    if (deps.connection() === 'preview' && provider.options.length > 1) provider.selectedIndex = 1;
    refresh();
  }
  for (const [label, prompt] of [
    ['结构', '分析这张图的趋势、关键拐点和成交量变化。'],
    ['关键位', '结合公开画线找出支撑和阻力，标注确认与失效的位置。'],
    ['复盘', '仅根据当前截止时间前的行情复盘，说明依据与不确定性。'],
    ['写 Pine', '请为这张图编写 Pine Script v6 指标。需求是'],
  ] as const) quick.append(button(label, () => prefill(prompt)));
  const attach = button('附截图', async () => {
    if (!review.screenshot) await ctx.prepare();
    const task = review.attach(ctx.capture);
    refresh();
    await task;
  });
  function attachPine() {
    if (!ctx.target().main) return notify('请切回主图再附加 Pine');
    shared = deps.share();
    attachedVersion = adapter.getCurrentSnapshot()?.meta.snapshotVersion;
    if (!shared) notify('请先在 Pine 编辑器中准备脚本');
    source.textContent = [shared?.source, shared?.result, shared?.diagnostics, shared?.report].filter(Boolean).join('\n');
  }
  const script = button('附 Pine', () => {
    if (shared) { shared = undefined; source.textContent = ''; }
    else attachPine();
  });
  // Capture just the provider, target and one future condition. Never carry a
  // manually composed draft, history or an attachment into a scheduled review.
  function prepareReview(pineSource?: string) {
    const at = ctx.target();
    const chosen = provider.value;
    if (!chosen || !at.main || at.asOfMs !== null || deps.connection() === 'offline') {
      notify('请在实时主图中先选择直连 AI 客户端');
      return;
    }
    if (draft.value || shared || review.published || loading || review.busy || review.referenceIds.length ||
        review.screenshot || range.value !== 'recent' || carry.checked || frames.some(([,f]) => f.checked) || orderflow.checked) {
      notify('请先清空提问草稿和附件，取消附加行情或历史，再启用自动复核');
      return;
    }
    const permission = pineSource !== undefined ?
      '允许本次 Pine 首次计算失败时自动向 ' + chosen + ' 发送当前源码、错误信息、主图近 60 根 K 线和指标？不附历史和截图。' :
      '允许条件首次命中时自动向 ' + chosen + ' 发送本次条件、主图近 60 根 K 线、指标和所选公开画线？不附历史、脚本或截图。';
    if (!confirm(permission + '助手可能连接云端。')) return;
    const stamp = version;
    let used = false;
    return (prompt: string, id?: string) => {
      if (used) return;
      used = true;
      try {
        const now = ctx.target();
        if (at.target !== now.target || at.chart !== now.chart || chosen !== provider.value || stamp !== version ||
            draft.value || shared || review.published || loading || review.busy || review.referenceIds.length ||
            review.screenshot || range.value !== 'recent' || carry.checked || frames.some(([,f]) => f.checked) ||
            orderflow.checked || deps.connection() === 'offline') return notify('问答上下文已更改，请手动复核');
        if (id && pineSource === undefined) review.reference(id);
        const q = pineSource === undefined ? review.publish(prompt) :
          review.publish('请解释 Pine 错误并提供一份完整的修复草稿。', { source: pineSource, diagnostics: prompt });
        activity = [pineSource === undefined ? '条件命中 · 单次授权' : 'Pine 报错 · 单次授权', '读取主图近期 K 线' + (id ? '和公开画线' : '')];
        localId = q.questionId;
        refresh();
        void bridge.rpc('assistant_start', { provider: chosen, question: q, history: [] }).catch(e => {
          if (localId === q.questionId) { withdraw(); refresh(); report(e); }
        });
      } catch (e) { stop(); refresh(); report(e); }
    };
  }
  const publish = button('发布给 MCP', async () => {
    if (loading || review.published || review.busy) return;
    const key = ctx.target().target;
    if (key !== activeKey || ctx.target().chart !== activeChart) return notify('图格已变化，请重新检查问题');
    const direct = !!provider.value;
    if (deps.connection() === 'offline' || (!direct && deps.connection() !== 'paired')) return notify('请先连接相应的本机桥');
    const message = draft.value.trim();
    const withHistory = direct && carry.checked;
    const stamp = ++version;
    loading = true;
    refresh();
    try {
      if (!review.screenshot) await ctx.prepare();
      const periods = frames.filter(([,el]) => el.checked).map(([tf]) => tf);
      const info = await ctx.extras(periods, orderflow.checked);
      if (key !== ctx.target().target || stamp !== version) return;
      if (shared) {
        const checked = checkedAttachment(shared, deps.share(), attachedVersion,
          review.frozenVersion ?? adapter.getCurrentSnapshot()?.meta.snapshotVersion);
        if (!checked) { shared = undefined; return notify('脚本或明细已更改，请重新附加'); }
        if ((shared.result && !checked.result) || (shared.report && !checked.report)) {
          shared = checked;
          source.textContent = [shared.source, shared.diagnostics].filter(Boolean).join('\n');
          return notify('摘要已过期，请确认附件后再次发送');
        }
      }
      const q = review.publish(message, shared, info);
      const previous = withHistory ? sessions.history(q) : [];
      if (direct && !confirm('发送至 ' + provider.value + '？该助手可能使用云端模型。将共享问题、图表行情、所选附件及 ' +
        previous.length + ' 轮历史文字。')) { stop(); return; }
      activity = ['冻结图格 ' + key, '读取 ' + q.recentBars.length + ' 根近期 K 线',
        ...(periods.length ? ['周期 ' + periods.join(' / ')] : []), ...(orderflow.checked ? ['盘口与足迹'] : [])];
      draft.value = '';
      timer = setTimeout(() => { if (review.published === q) { withdraw(); refresh(); notify('问题已过期'); } }, 900000);
      if (direct) {
        localId = q.questionId;
        refresh();
        await bridge.rpc('assistant_start', { provider: provider.value, question: q, history: previous });
      }
    } catch (err) {
      if (stamp === version) { if (review.published) withdraw(); report(err); }
    } finally { if (version === stamp) loading = false; }
  });
  const cancel = button('撤回', withdraw);
  const copy = button('复制请求', async () => {
    const { question } = review.read();
    if (!question || localId) return;
    await navigator.clipboard.writeText('请调用 get_chart_question 读取我在 Vela 发布的问题 ' +
      question.questionId + '。仅在 ID 匹配时分析，用 reply_to_chart_question 回复图表。图形建议放入 proposals 数组，脚本放入 pineDraft。');
    notify('已复制，请粘贴到已配对的 AI 客户端');
  });
  function updatePublish() {
    publish.disabled = !!review.published || loading || review.busy || !draft.value.trim() ||
      deps.connection() === 'offline' || (!provider.value && deps.connection() !== 'paired');
    publish.textContent = loading ? '获取上下文…' : provider.value ? '发送给 ' + provider.value : '发布给 MCP';
  }
  draft.oninput = updatePublish;
  draft.onkeydown = e => {
    if (!e.isComposing && e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); publish.click(); }
  };
  header.append(node('h2', '图表问答'), current);
  tools.append(attach, script, button('Pine 编辑器', deps.openEditor));
  actions.append(publish, copy, cancel);
  publish.className = copy.className = 'jr-primary';
  root.append(header, providerRow, log, savedLayers, status, reference, image, code, quick, draft, tools, options, actions, hint, release);
  deps.host.prepend(root);

  function refresh() {
    if (!adapter.getCurrentSnapshot()) return;
    let at: ReturnType<typeof ctx.target>;
    try { at = ctx.target(); } catch {
      if (review.published || loading || review.busy || review.referenceIds.length || review.screenshot) stop();
      root.inert = true;
      current.textContent = '等待图格同步';
      return;
    }
    root.inert = false;
    const ws = adapter.getWorkspace();
    if (watched !== ws) {
      stopWatching.forEach(dispose => dispose());
      watched = ws;
      stopWatching = [ws.on('cell:active', () => queueMicrotask(refresh)), ws.on('layout:changed', () => queueMicrotask(refresh))];
    }
    if (activeKey !== at.target || activeChart !== at.chart) {
      stopChart?.();
      stopChart = at.chart.on('market:changed', () => queueMicrotask(refresh));
      activeChart = at.chart;
      layerSignature = '';
      if (activeKey) {
        stop();
        if (activeKey !== at.target) {
          draft.value = '';
          orderflow.checked = false;
          for (const [,box] of frames) box.checked = false;
        }
      }
      activeKey = at.target;
      restore();
    }
    if (!review.refresh()) { stop(); notify('图表或画线已变化，待答问题已撤回'); }
    refreshLayers(at.main);
    const q = review.published;
    const replay = at.asOfMs !== null;
    current.textContent = at.cell.id + ' · ' + at.market.symbol + ' · ' + at.timeframe + (replay ? ' · 回放' : '');
    orderflow.disabled = replay;
    if (replay) orderflow.checked = false;
    carry.disabled = replay || !provider.value;
    if (carry.disabled) carry.checked = false;
    contextInfo.textContent = '附加周期独立取样。副图格单独取数，截图隐藏全部画线。回放不附历史对话。';
    reference.replaceChildren();
    const drawings = review.referenceIds.length ? ctx.publicDrawings() : [];
    for (const id of review.referenceIds) {
      const d = drawings.find(item => item.id === id);
      if (!d) continue;
      const label = [d.text || kindLabels[d.kind], d.anchors.map(a => a.price).join(' → ')].join(' · ');
      const chip = button(label + ' ×', () => review.reference(id));
      chip.disabled = !!q;
      chip.title = label;
      reference.append(chip);
    }
    reference.hidden = !reference.childElementCount;
    image.hidden = !review.screenshot;
    if (!review.screenshot) image.removeAttribute('src');
    else if (image.getAttribute('src') !== review.screenshot) image.src = review.screenshot;
    code.hidden = !shared;
    codeLabel.textContent = shared?.report || shared?.diagnostics ? '查看所附 Pine 源码和明细' :
      shared?.result ? '将分享 Pine 源码和本地运行摘要' : '将分享 Pine 源码';
    attach.textContent = review.screenshot ? '移除截图' : '附截图';
    script.textContent = shared ? '移除 Pine' : '附 Pine';
    draft.disabled = provider.disabled = history.disabled = loading;
    attach.disabled = script.disabled = loading || review.busy;
    cfg.disabled = !!q || loading;
    range.disabled = !!review.screenshot;
    providerRow.hidden = options.hidden = publish.hidden = draft.hidden = quick.hidden = tools.hidden = !!q;
    copy.hidden = !q || !!localId;
    cancel.hidden = !q && !loading;
    cancel.textContent = localId || loading ? '停止' : '撤回';
    clear.hidden = !log.childElementCount;
    release.hidden = !lock || !!q;
    updatePublish();
    status.textContent = q ? [q.prompt, localId ? activity.at(-1) : '等待 MCP 回复', stream].join('\n') : '';
    status.hidden = !q;
    hint.textContent = q ? localId ? '回复结束后可审核建议。停止会丢弃未完成的回复。' : '复制请求到配对的客户端。撤回后拒绝迟到的回复。' :
      provider.value || deps.connection() === 'paired' ? '共享当前图格近 60 根 K 线、指标读数、所选引用和附件。私密画线排除在外。' :
      deps.connection() === 'preview' ? '独立预览可配置助手，或通过 MCP 客户端的配对链接提问。' :
      '连接本机桥后可提问。草稿留在此页。';
  }
  function deliver(input: unknown) {
    const parsed = ChartReplySchema.parse(input);
    refresh();
    const pending = review.read().question;
    if (!pending || pending.questionId !== parsed.questionId) throw new JanusServiceError('NOT_FOUND', 'Question expired', 404);
    const all = [...proposals, ...parsed.proposals?.map(d => proposalDrawing(pending, d)) ?? []];
    if (all.length > 24) throw Error('每轮最多 24 条建议');
    const { question, reply } = review.answer(parsed);
    const item = sessions.append(question, reply, localId ? provider.value : 'MCP', activity);
    const turn = article(item);
    updateHistory();
    if (reply.pineDraft) {
      const preview = node('details');
      const pine = reply.pineDraft;
      preview.append(node('summary', '查看 AI 脚本草稿'), node('pre', pine), button('送入编辑器', () => deps.stageDraft(pine)));
      turn.append(preview);
    }
    if (reply.edits) turn.append(editPanel(adapter, question, reply.edits, notify));
    if (all.length) {
      const refs = question.references ?? (question.reference ? [question.reference] : []);
      turn.append(layerPanel(adapter, question, all, notify, () => {
        const current = ctx.publicDrawings();
        return refs.every(d => current.some(item => item.id === d.id &&
          JSON.stringify(DrawingIRSchema.parse(item)) === JSON.stringify(d)));
      }));
    }
    localId = '';
    stop();
    refresh();
    log.scrollTop = log.scrollHeight;
    notify('已收到图表回复');
    deps.record(question, reply);
    return { delivered: true, questionId: question.questionId };
  }
  bridge.onAssistant = event => {
    if (event.questionId !== localId) return;
    if (!review.refresh() || !review.published) { stop(); refresh(); return; }
    if (event.kind === 'activity') activity.push(event.text);
    if (event.kind === 'delta') {
      stream += event.text;
      status.textContent = [review.published.prompt, activity.at(-1), stream].join('\n');
      status.scrollTop = status.scrollHeight;
      return;
    }
    if (event.kind === 'done') {
      try { deliver({ ...parseAssistantResponse(stream), questionId: localId }); }
      catch { withdraw(); notify('回复格式不符合要求，问题已恢复'); }
    } else if (event.kind === 'error') { withdraw(); notify(event.text); }
    refresh();
  };
  refresh();
  return {
    refresh, connect, prefill, prepareReview,
    disconnect() {
      withdraw();
      provider.replaceChildren(new Option('MCP 客户端', ''));
      refresh();
    },
    reset() {
      stop();
      // Keep the previous key until the new chart is ready. Otherwise a live
      // research draft can cross into another instrument or a historical replay.
      activeChart = undefined;
      refresh();
    },
    destroy() { stop(); stopChart?.(); stopWatching.forEach(dispose => dispose()); bridge.onAssistant = undefined; },
    async ask(id: string) {
      try {
        const at = ctx.target();
        if (!at.main && !review.referenceIds.includes(id)) {
          if (adapter.getDefaultOwnerPrivate() || at.asOfMs !== null) throw Error('默认私密或回放期间不可引用副图画线');
          if (!confirm('将这条副图画线作为本次公开引用？发送时会包含文字与坐标。')) return;
        }
        if (!review.screenshot) await ctx.prepare();
        review.reference(id);
        refresh();
        draft.focus();
      } catch (error) { report(error); }
    },
    locate(id: string) {
      const session = sessions.locate(activeKey, id);
      if (session && session !== sessions.selected && !loading && !review.published) restore(session);
      const item = [...log.children].find(n => (n as HTMLElement).dataset.turn === id);
      if (!item) return notify('本轮记录不在当前会话');
      item.scrollIntoView({ block: 'nearest' });
    },
    state(input?: unknown): TurnState {
      if (review.published) refresh();
      const { question } = review.read();
      const at = ctx.target();
      if (question && !localId && input && typeof input === 'object' && 'completed' in input &&
          'questionId' in input && input.questionId === question.questionId &&
          typeof input.completed === 'string' && activity.length < 16) activity.push('MCP · ' + input.completed);
      return { target: question?.target ?? at.target, asOfMs: at.asOfMs,
        questionId: question?.questionId ?? null, snapshotVersion: question?.snapshotVersion ?? null,
        expiresAt: question?.expiresAt ?? null };
    },
    read() {
      if (localId || !review.published) return { question: null };
      refresh();
      if (review.published) { lock = true; if (!activity.includes('MCP 读取问题')) activity.push('MCP 读取问题'); }
      return review.read();
    },
    stage(raw: unknown) {
      refresh();
      const { question } = review.read();
      const { questionId, proposal } = raw as { questionId: string; proposal: unknown };
      if (!question || localId || questionId !== question.questionId || proposals.length >= 24) throw Error('问题已失效');
      const item = proposalDrawing(question, proposal);
      proposals.push(item);
      activity.push('暂存绘图建议');
      return item;
    },
    reply(input: unknown) {
      if (localId) throw Error('正在等待本地助手回复');
      return deliver(input);
    },
  };
}
