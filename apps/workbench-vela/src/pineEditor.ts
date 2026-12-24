import { createSparkline } from '@luxalgo/vela-ui/sparkline';
import { createToggleGroup } from '@luxalgo/vela-ui/toggle-group';
import type { VelaAdapter } from '@tragent-janus/adapter-vela';
import { createPineSession, errorLine, example, maxSource, pineContext, strategyExample, summarize, type PineStatus } from './pineRuntime';
import { filterLibrary, libraryKey, librarySchema, propose, type Library, type ScriptBuffer } from './pineLibrary';
import { comparison, type Comparison, type Inputs } from './pineReport';
import type { mountCode } from './pineCode';
import './pineEditor.css';

function node<K extends keyof HTMLElementTagNameMap>(tag: K, text = '', label?: string) {
  const item = document.createElement(tag);
  item.textContent = text;
  if (label) { item.setAttribute('aria-label', label); item.title = label; }
  return item;
}
function action(text: string, label: string, handler: () => void) {
  const btn = node('button', text, label);
  btn.type = 'button';
  btn.onclick = () => handler();
  return btn;
}
function row(...parts: (HTMLElement | string)[]) {
  const result = node('div');
  result.className = 'pine-row';
  result.append(...parts);
  return result;
}
const numeric = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 4 });
const describeInputs = (inputs: Inputs) => Object.entries(inputs).map(([key, v]) => key + '=' + v).join(' · ');

export function createPineEditor(
  adapter: VelaAdapter, notify: (msg: string) => void, live = () => false, ask?: (prompt: string) => void,
  authorizeFix?: (source: string) => ((diagnostic: string) => void) | undefined,
) {
  let source = example;
  let baseline = source;
  let files: Library = [];
  let code: ReturnType<typeof mountCode> | undefined;
  let loading = false;
  let destroyed = false;
  let status: PineStatus = { busy: false, mounted: false };
  let spark: ReturnType<typeof createSparkline> | undefined;
  let proposal: ReturnType<typeof propose>;
  let prior: ScriptBuffer | undefined;
  let destroyDiff: (() => void) | undefined;
  let attachment: Awaited<ReturnType<typeof session.report>> | undefined;
  let reportRequest = 0;
  let comparisons: Comparison[] = [];
  let comparisonChart: ReturnType<typeof adapter.getChart> | undefined;
  let page = 'result';
  const session = createPineSession(adapter, render, undefined, live);

  const root = node('section', '', 'Pine 编辑器');
  root.className = 'janus-pine';
  root.hidden = true;
  const head = node('header');
  const selector = node('select', '', '脚本库');
  const name = node('input', '', '脚本名称');
  name.maxLength = 64;
  name.placeholder = '脚本名称';
  name.value = 'Janus EMA';
  const dirty = node('span');
  const host = node('div');
  host.className = 'pine-source';
  const diff = node('div');
  diff.className = 'pine-source';
  diff.hidden = true;
  const info = node('div');
  info.className = 'pine-result';
  const summary = node('p');
  const metrics = node('div');
  const feedback = node('p');
  feedback.setAttribute('role', 'status');
  const submit = action('运行', '在主图运行或替换脚本 (⌘ / Ctrl + Enter)', execute);
  submit.className = 'pine-run';
  const remove = action('移除', '从主图移除脚本', () => status.busy ? session.reset() : session.remove());
  const append = action('叠加', '保留已挂载脚本并新增一份', () => execute(true));
  const close = action('×', '收起 Pine 编辑器', hide);
  close.className = 'pine-close';
  const line = action('定位', '跳到错误行', () => code?.goTo(errorLine(status.error ?? '') ?? 0));
  const message = row(feedback, line);
  const rollback = action('回滚', '恢复接受改动前的代码', () => {
    if (!prior || !confirm('恢复接受改动前的源码？其后的编辑将被替换，图上脚本不会自动更新。')) return;
    loadBuffer(prior);
  });
  const saveBtn = action('保存', '保存版本 (⌘ / Ctrl + S)', save);
  const originalHead = [node('strong', 'Pine'), selector, name, dirty, saveBtn, append, submit, remove, close];

  const views = [
    { value: 'result', label: '结果' }, { value: 'library', label: '版本' },
    { value: 'mounted', label: '挂载' }, { value: 'compare', label: '对照' },
    { value: 'ai', label: 'AI' },
  ];
  const tabs = createToggleGroup({ label: 'Pine 工具', size: 'sm', fill: true, items: views, onValueChange: show });
  tabs.el.classList.add('pine-tabs');
  const result = node('div');
  const library = node('div');
  const studies = node('div');
  const compare = node('div');
  const ai = node('div');
  const sections = [result, library, studies, compare, ai];
  function show(next: string) {
    page = root.dataset.page = next;
    tabs.setValue(next);
    sections.forEach((part, i) => { part.hidden = views[i]?.value !== next; });
    if (next === 'mounted') showStudies();
    if (next === 'compare') showComparison();
    if (next === 'ai') showAttachments();
    info.scrollTop = 0;
  }

  function discardEvidence() {
    reportRequest++;
    attachment = undefined;
    allowError.checked = false;
    attach.disabled = false;
    attach.textContent = '准备明细';
    attachmentNote.textContent = '';
    attachmentText.textContent = '';
    preview.hidden = true;
  }
  function refresh() {
    session.refresh();
    if (comparisons.length && (comparisonChart !== adapter.getChart() || !pineContext(adapter))) {
      comparisons = [];
      if (page === 'compare') showComparison();
    }
    const label = pineContext(adapter);
    submit.disabled = status.busy || !label || !code || !!proposal;
    append.disabled = submit.disabled || session.studies().length >= 8;
    submit.textContent = status.busy ? '计算中…' : status.mounted ? '更新' : '运行';
    remove.disabled = !status.mounted && !status.busy;
    remove.textContent = status.busy ? '停止' : '移除';
    rollback.hidden = !prior;
    const diagnostic = session.diagnostic(source);
    feedback.className = diagnostic ? 'pine-error' : '';
    feedback.textContent = diagnostic ? diagnostic.slice(0, 700) : !label ? '等待行情，回放期间暂停运行' :
      status.busy ? '正在计算…' : status.mounted ? label + ' · 已挂载 ' + session.studies().length : label + ' · 主图';
    line.hidden = !errorLine(diagnostic ?? '');
    dirty.textContent = source === baseline ? '' : '●';
    dirty.title = '有未保存的修改';
    if (attachment && session.evidence(source)?.run !== attachment.run) {
      discardEvidence();
      attachmentNote.textContent = '运行明细已过期，请重新准备附件。';
    }
    if (page === 'ai') {
      allowError.disabled = !diagnostic;
      if (!diagnostic) allowError.checked = false;
      fix.disabled = !diagnostic;
    }
  }

  function render(state: PineStatus) {
    status = state;
    if (destroyed) return;
    refresh();
    if (page === 'mounted') showStudies();
    if (page === 'compare') showComparison();
    if (page === 'ai') showAttachments();
    const run = state.run;
    summary.textContent = run ? summarize(run) : state.mounted ? '等待脚本结果' : '运行后在这里查看指标数值或模拟策略表现。';
    spark?.destroy();
    spark = undefined;
    metrics.replaceChildren();
    if (!run?.strategy || root.hidden || !run.complete || state.busy) return;
    const initial = run.strategy.initialCapital;
    void run.trades().then(trades => {
      if (status !== state || destroyed || root.hidden) return;
      const values = [initial];
      for (const trade of trades) {
        if (!trade.open && trade.pnl != null) values.push(values.at(-1)! + trade.pnl);
      }
      if (values.length < 2) return;
      spark = createSparkline({ values, baseline: initial, width: 178, height: 45, area: true });
      metrics.append(node('small', '模拟已实现权益 · 按平仓顺序'), spark.el);
    }).catch(() => { /* An older worker can stop while reading its optional ledger. */ });
  }

  function execute(keep = false, inputs?: Inputs, props?: Inputs, onCompileError?: (message: string) => void) {
    if (submit.disabled) return;
    discardEvidence();
    show('result');
    void session.execute(source, { title: name.value.trim(), append: keep, inputs, props, onCompileError });
  }

  const search = node('input', '', '搜索脚本名称或源码');
  search.placeholder = '搜索名称或源码';
  search.type = 'search';
  const category = node('select', '', '脚本分类');
  category.append(new Option('全部', 'all'), new Option('收藏', 'star'), new Option('指标', 'indicator'), new Option('策略', 'strategy'));
  const libraryRows = node('div');
  library.append(row(search, category), libraryRows);
  search.oninput = category.onchange = list;

  function list() {
    selector.replaceChildren(new Option('脚本库', ''), new Option('新建脚本', 'new'),
      new Option('示例 · EMA', 'ema'), new Option('示例 · 双均线策略', 'strategy'));
    files.forEach((file, i) => selector.add(new Option((file.favorite ? '★ ' : '') +
      file.name + ' · ' + new Date(file.saved).toLocaleString('zh-CN'), String(i))));
    const items = filterLibrary(files, search.value, category.value);
    libraryRows.replaceChildren();
    if (!items.length) libraryRows.append(node('small', files.length ? '当前没有匹配版本' : '点击保存即可保留当前版本。'));
    for (const file of items) {
      const card = node('article');
      const title = action(file.name, '打开 ' + file.name, () => replace(file.source, file.name));
      const star = action(file.favorite ? '★' : '☆', (file.favorite ? '取消收藏 ' : '收藏 ') + file.name,
        () => store(files.map(f => file === f ? { ...file, favorite: !file.favorite } : f)));
      star.setAttribute('aria-pressed', String(file.favorite));
      const compareCode = action('对比', '对比版本 ' + file.name, () => void stage(file.source, file.name));
      const deleteFile = action('删除', '删除版本 ' + file.name, () => {
        if (confirm('删除此本地版本？已挂载的脚本仍将运行。') && store(files.filter(f => f !== file))) {
          if (file.name === name.value.trim() && file.source === source) baseline = '';
          refresh();
        }
      });
      card.append(row(title, star), row(node('small', new Date(file.saved).toLocaleString('zh-CN')), compareCode, deleteFile));
      libraryRows.append(card);
    }
  }

  function loadBuffer(buffer: ScriptBuffer) {
    discardEvidence();
    prior = undefined;
    baseline = buffer.baseline;
    source = buffer.source;
    name.value = buffer.name;
    code?.set(source);
    show('result');
    refresh();
  }
  function replace(text: string, title: string) {
    if (proposal || source !== baseline && text !== source && !confirm('替换当前未保存的 Pine 草稿？')) return false;
    loadBuffer({ source: text, name: title, baseline: text });
    return true;
  }

  function store(next: Library) {
    try { localStorage.setItem(libraryKey, JSON.stringify(next)); }
    catch { notify('无法保存脚本，请检查本地存储空间'); return false; }
    files = next;
    list();
    return true;
  }
  function save() {
    if (proposal) return;
    const title = name.value.trim();
    if (!title || !source.trim() || source.length > maxSource) return notify('需要脚本名称和 1 至 32,000 个字符的源码');
    if (files.some(f => f.name === title && f.source === source)) return notify('相同版本已保存');
    if (files.length >= 40) return notify('已保存 40 个版本，请先删除旧版本');
    if (store([{ name: title, source, saved: Date.now(), favorite: false }, ...files])) {
      baseline = source;
      refresh();
      notify('已在本机保存新版本');
    }
  }
  selector.onchange = () => {
    const id = selector.value;
    selector.value = '';
    if (id === 'new') replace('//@version=6\n', '');
    else if (id === 'ema') replace(example, 'Janus EMA');
    else if (id === 'strategy') replace(strategyExample, 'Janus MA Cross');
    else if (id) {
      const file = files[Number(id)];
      if (file) replace(file.source, file.name);
    }
  };

  function showStudies() {
    const items = session.studies();
    studies.replaceChildren(node('small', '更新会替换当前脚本。点「叠加」可保留多份，上限 8 个。'));
    for (const item of items) {
      const current = session.selected() === item.id;
      const select = action(current ? '当前' : '切换', '切换到 ' + item.title, () => {
        if (replace(item.source, item.title)) session.select(item.id);
      });
      const stop = action('移除', '移除 ' + item.title, () => session.remove(item.id));
      select.disabled = status.busy || !!proposal || current && item.source === source;
      stop.disabled = status.busy;
      const card = node('article');
      card.append(row(node('strong', item.title), select, stop));
      card.append(node('small', item.run ? summarize(item.run) : '脚本已隐藏或正在计算'));
      studies.append(card);
    }
  }

  const pin = action('记录本次模拟', '保存本次策略结果到对照表', () => {
    const data = session.evidence(source);
    if (!data?.run.strategy) return notify('请先在当前行情运行策略，待计算完成再记录');
    if (comparisons.length >= 8) return notify('请先移除旧记录，最多对照 8 份');
    const item = comparison(name.value.trim() || data.run.title, data);
    if (comparisons.some(other => JSON.stringify(other) === JSON.stringify(item))) return notify('相同结果已记录');
    comparisons.push(item);
    comparisonChart = adapter.getChart();
    discardEvidence();
    showComparison();
  });
  const parameters = node('div');
  const records = node('div');
  compare.append(pin, parameters, records);
  let parameterKey = '';
  function showComparison() {
    const handle = session.handle();
    const inputs = handle?.inputValues() ?? {};
    const key = JSON.stringify([handle?.id, inputs]);
    if (parameterKey !== key) {
      parameterKey = key;
      parameters.replaceChildren();
      if (handle) {
        const fields = new Map<string, HTMLInputElement>();
        for (const input of handle.inputs) {
          if (input.type !== 'int' && input.type !== 'float') continue;
          const field = node('input', '', input.title || input.key);
          field.type = 'number';
          field.step = String(input.step ?? (input.type === 'int' ? 1 : 'any'));
          field.value = String(inputs[input.key] ?? input.defval);
          if (input.min != null) field.min = String(input.min);
          if (input.max != null) field.max = String(input.max);
          fields.set(input.key, field);
          parameters.append(row(node('span', input.title || input.key), field));
        }
        if (fields.size) parameters.append(action('叠加参数版本', '用新参数叠加当前脚本', () => {
          if (status.busy || session.handle()?.id !== handle.id || source !== handle.source) return notify('请先运行当前源码');
          const next = { ...inputs };
          for (const [id, input] of fields) {
            if (!Number.isFinite(input.valueAsNumber) || !input.reportValidity()) return notify('参数超出范围');
            next[id] = input.valueAsNumber;
          }
          execute(true, next, handle.propValues());
        }));
      }
    }
    records.replaceChildren(node('small', '用于对比手动运行的版本。不同快照或初始资金下的结果不可直接比较。'));
    for (const [i, item] of comparisons.entries()) {
      const card = node('article');
      const s = item.strategy;
      const total = s.wins + s.losses + s.even;
      card.append(row(node('strong', (i + 1) + ' · ' + item.label),
        action('移除', '移除对照记录 ' + (i + 1), () => {
          comparisons.splice(i, 1); discardEvidence(); showComparison();
        })), node('small', item.version.slice(0, 8) + ' · ' + describeInputs(item.inputs)),
        node('p', '初始资金 ' + numeric.format(s.initialCapital) + ' · 净盈亏 ' + numeric.format(s.netPnl) +
          ' · 回撤 ' + numeric.format(s.maxDrawdown) + ' · 胜率 ' + (total ? (s.wins * 100 / total).toFixed(1) + '%' : '—')));
      records.append(card);
    }
  }

  const allowError = node('input', '', '分享当前脚本诊断');
  allowError.type = 'checkbox';
  const errorChoice = node('label');
  errorChoice.append(allowError, '附当前错误信息');
  const choices = node('div');
  let choicesKey = '';
  const plots = new Map<string, HTMLInputElement>();
  let includeTrades: HTMLInputElement | undefined;
  let includeComparisons: HTMLInputElement | undefined;
  const attachmentNote = node('small');
  attachmentNote.setAttribute('role', 'status');
  const preview = node('details');
  preview.hidden = true;
  const attachmentText = node('pre');
  preview.append(node('summary', '查看将附加的明细'), attachmentText);
  const attach = action('准备明细', '为 AI 准备所选历史序列与模拟交易', async () => {
    if (attachment) return discardEvidence();
    const request = ++reportRequest;
    attach.disabled = true;
    try {
      const ready = await session.report(source, {
        plots: [...plots].filter(([, input]) => input.checked).map(([key]) => key),
        trades: !!includeTrades?.checked, comparisons: includeComparisons?.checked ? [...comparisons] : [],
      });
      if (destroyed || request !== reportRequest || session.evidence(source)?.run !== ready.run) return;
      attachment = ready;
      preview.hidden = false;
      attachmentText.textContent = ready.text;
      attachmentNote.textContent = '明细已准备 · ' + ready.text.length.toLocaleString() + ' 字符';
    } catch (error) {
      if (request === reportRequest) attachmentNote.textContent = error instanceof Error ? error.message : '明细准备失败';
    } finally {
      if (request === reportRequest) {
        attach.disabled = false;
        showAttachments();
      }
    }
  });
  function showAttachments() {
    const run = status.run;
    const key = JSON.stringify([run?.id, Object.keys(run?.plots ?? {}), !!run?.strategy, comparisons.length]);
    if (key !== choicesKey) {
      choicesKey = key;
      plots.clear();
      choices.replaceChildren();
      function choice(title: string) {
        const item = node('label');
        const field = node('input');
        field.type = 'checkbox';
        field.onchange = () => { discardEvidence(); showAttachments(); };
        item.append(field, title);
        choices.append(item);
        return field;
      }
      for (const label of Object.keys(run?.plots ?? {})) plots.set(label, choice(label + ' · 全序列'));
      includeTrades = run?.strategy ? choice('模拟交易明细') : undefined;
      includeComparisons = comparisons.length ? choice('策略对照摘要') : undefined;
    }
    attach.hidden = !choices.childElementCount;
    attach.textContent = attachment ? '移除明细' : '准备明细';
    refresh();
  }

  const fix = action('附错误请 AI 修复', '准备源码和错误信息供 AI 修复', () => {
    if (!session.diagnostic(source)) return;
    allowError.checked = true;
    ask?.('请解释 Pine 编译或运行错误，并通过 pineDraft 提交完整修复方案。');
  });
  const optimize = action('请 AI 优化', '准备脚本改进问题', () => {
    if (!attachment && [...choices.querySelectorAll('input')].some(field => field.checked)) return notify('请先准备所选明细');
    ask?.('请检查 Pine 脚本的前视偏差与参数敏感性，结合所附结果比较不同版本，说明局限并通过 pineDraft 提交改进建议。');
  });
  ai.append(node('small', '分享前请检查脚本和附件是否包含私密信息。自动反馈仅限单次授权的运行。'),
    errorChoice, choices, row(attach, attachmentNote), preview);
  if (ask) ai.append(row(fix, optimize));
  if (authorizeFix) ai.append(action('运行，出错时请 AI 修复', '仅本次运行出错时发送源码和错误信息', () => {
    if (submit.disabled || !live()) return notify('请先连接实时主图并完成代码审核');
    const buffer = source;
    const send = authorizeFix(buffer);
    if (send) execute(false, undefined, undefined, message => {
      if (!destroyed && source === buffer) send(message);
    });
  }));

  function dismiss() {
    destroyDiff?.();
    destroyDiff = undefined;
    proposal = undefined;
    diff.replaceChildren();
    root.classList.remove('pine-review');
    host.hidden = false;
    diff.hidden = true;
    head.replaceChildren(...originalHead);
    info.hidden = false;
    refresh();
    if (code) code.focus();
    else void loadCode();
  }

  async function stage(text: string, title: string) {
    if (proposal) return notify('请先处理现有的改动预览');
    const current = propose({ source, name: name.value, baseline }, title, text);
    if (!current) return notify('脚本相同、为空或超过 32,000 个字符');
    proposal = current;
    const accept = action('接受改动', '接受代码改动，不运行', () => {
      if (proposal !== current || current.before.source !== source) return notify('源码已变化，请重新比较');
      dismiss();
      loadBuffer(current.after);
      prior = current.before;
      refresh();
    });
    accept.disabled = true;
    root.hidden = false;
    root.classList.add('pine-review');
    info.hidden = host.hidden = true;
    diff.hidden = false;
    head.replaceChildren(node('strong', '代码改动 · ' + title), node('small', '仅预览，接受后需手动运行'), accept,
      action('放弃', '放弃本次代码改动', dismiss), close);
    refresh();
    try {
      const editor = await import('./pineCode');
      if (destroyed || proposal !== current) return;
      const mount = node('div');
      mount.className = 'pine-merge';
      diff.append(mount);
      const dispose = await editor.mountDiff(mount, current.before.source, current.after.source);
      if (destroyed || proposal !== current) { dispose(); return; }
      destroyDiff = dispose;
      accept.disabled = false;
      if (!code && !loading) await loadCode();
    } catch {
      if (!destroyed && proposal === current) { dismiss(); notify('改动预览加载失败，原脚本未变更'); }
    }
  }

  function hide() { root.hidden = true; }
  async function loadCode() {
    if (loading || code) return;
    loading = true;
    try {
      const editor = await import('./pineCode');
      if (destroyed) return;
      code = editor.mountCode(host, source, value => {
        if (value !== source) discardEvidence();
        source = value;
        refresh();
      }, save, execute);
      refresh();
      if (!root.hidden && !proposal) code.focus();
    } catch { notify('编辑器未加载，请刷新页面重试'); }
    finally { loading = false; }
  }
  function open() {
    if (destroyed) return;
    root.hidden = false;
    if (proposal) return;
    render(status);
    if (code) code.focus();
    else void loadCode();
  }

  try { files = librarySchema.parse(JSON.parse(localStorage.getItem(libraryKey) ?? '[]')); }
  catch { notify('本地 Pine 脚本库读取失败'); }
  list();
  head.append(...originalHead);
  result.append(message, rollback, summary, metrics, node('small', '仅运行可信脚本。版本保存在此浏览器，分享须经确认。'));
  info.append(tabs.el, ...sections);
  root.append(head, host, diff, info);
  document.body.append(root);
  show('result');
  return {
    toggle: () => root.hidden ? open() : hide(),
    open,
    stageDraft: (text: string) => void stage(text, 'AI 草稿'),
    share: () => session.share(source, allowError.checked, attachment),
    refresh,
    reset() {
      comparisons = [];
      discardEvidence();
      session.reset();
    },
    destroy() {
      destroyed = true;
      reportRequest++;
      session.reset();
      code?.destroy();
      destroyDiff?.();
      tabs.destroy();
      spark?.destroy();
      root.remove();
    },
  };
}
