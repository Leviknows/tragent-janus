import { createSparkline } from '@luxalgo/vela-ui/sparkline';
import type { VelaAdapter } from '@tragent-janus/adapter-vela';
import { z } from 'zod';
import { createPineSession, errorLine, example, maxSource, pineContext, strategyExample, summarize, type PineStatus } from './pineRuntime';
import type { mountCode } from './pineCode';
import './pineEditor.css';

const libraryKey = 'janus:vela:pine:v1';
const librarySchema = z.array(z.object({
  name: z.string().trim().min(1).max(64), source: z.string().min(1).max(maxSource), saved: z.number().int().nonnegative(),
})).max(40);
type Library = z.infer<typeof librarySchema>;

function node<K extends keyof HTMLElementTagNameMap>(tag: K, text = '', label?: string) {
  const item = document.createElement(tag);
  item.textContent = text;
  if (label) { item.setAttribute('aria-label', label); item.title = label; }
  return item;
}
function action(text: string, label: string, handler: () => void) {
  const btn = node('button', text, label);
  btn.type = 'button';
  btn.onclick = handler;
  return btn;
}

export function createPineEditor(adapter: VelaAdapter, notify: (msg: string) => void, live = () => false) {
  let source = example;
  let baseline = source;
  let files: Library = [];
  let code: ReturnType<typeof mountCode> | undefined;
  let loading = false;
  let destroyed = false;
  let status: PineStatus = { busy: false, mounted: false };
  let spark: ReturnType<typeof createSparkline> | undefined;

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
  const info = node('div');
  info.className = 'pine-result';
  const summary = node('p');
  const metrics = node('div');
  const feedback = node('p');
  feedback.setAttribute('role', 'status');
  const shortcut = node('small', '仅运行可信脚本。脚本保存在此浏览器，AI 需手动附加。');
  const session = createPineSession(adapter, render, undefined, live);
  const submit = action('运行', '在主图运行或替换脚本 (⌘ / Ctrl + Enter)', execute);
  submit.className = 'pine-run';
  const remove = action('移除', '从主图移除脚本', () => session.reset());
  const close = action('×', '收起 Pine 编辑器', hide);
  close.className = 'pine-close';
  const line = action('定位', '跳到错误行', () => code?.goTo(errorLine(status.error ?? '') ?? 0));
  const message = node('div');
  message.append(feedback, line);

  function refresh() {
    session.refresh();
    const label = pineContext(adapter);
    submit.disabled = status.busy || !label || !code;
    submit.textContent = status.busy ? '计算中…' : status.mounted ? '更新' : '运行';
    remove.disabled = !status.mounted && !status.busy;
    remove.textContent = status.busy ? '停止' : '移除';
    if (!status.error) feedback.textContent = !label ? '等待行情，回放期间暂停运行' :
      status.busy ? '正在计算…' : status.mounted ? label + ' · 已挂载' : label + ' · 主图';
    dirty.textContent = source === baseline ? '' : '●';
    dirty.title = '有未保存的修改';
  }

  function render(state: PineStatus) {
    status = state;
    refresh();
    feedback.className = state.error ? 'pine-error' : '';
    if (state.error) feedback.textContent = state.error.slice(0, 700);
    line.hidden = !errorLine(state.error ?? '');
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
    }).catch(() => { /* The worker may have stopped while reading the optional ledger. */ });
  }

  function execute() {
    if (!submit.disabled) void session.execute(source);
  }

  function list() {
    selector.replaceChildren(new Option('脚本库', ''), new Option('新建脚本', 'new'),
      new Option('示例 · EMA', 'ema'), new Option('示例 · 双均线策略', 'strategy'));
    files.forEach((file, i) => selector.add(new Option(file.name + ' · ' + new Date(file.saved).toLocaleString('zh-CN'), String(i))));
  }

  function replace(text: string, title: string, draft = false) {
    if (text === source && title === name.value) return;
    if (source !== baseline && !confirm('替换当前未保存的 Pine 草稿？')) return;
    baseline = draft ? '' : text;
    source = text;
    name.value = title;
    code?.set(text);
    refresh();
  }

  function store(next: Library) {
    try { localStorage.setItem(libraryKey, JSON.stringify(next)); }
    catch { notify('无法保存脚本，请检查本地存储空间'); return false; }
    files = next;
    list();
    return true;
  }
  function save() {
    const title = name.value.trim();
    if (!title || !source.trim() || source.length > maxSource) return notify('需要脚本名称和 1 至 32,000 个字符的源码');
    if (files.some(f => f.name === title && f.source === source)) return notify('相同版本已保存');
    if (files.length >= 40) return notify('已保存 40 个版本，请先删除旧版本');
    if (store([{ name: title, source, saved: Date.now() }, ...files])) {
      baseline = source;
      refresh();
      notify('已在本机保存新版本');
    }
  }

  function forget() {
    const index = files.findIndex(f => f.name === name.value.trim() && f.source === source);
    if (index < 0) return notify('请先从脚本库选择要删除的版本');
    if (confirm('删除此本地版本？已挂载的脚本仍将运行。') && store(files.filter((_, i) => i !== index))) {
      baseline = '';
      refresh();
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

  function hide() { root.hidden = true; }
  async function open() {
    if (destroyed) return;
    root.hidden = false;
    render(status);
    if (code) return code.focus();
    if (loading) return;
    loading = true;
    try {
      const editor = await import('./pineCode');
      if (destroyed) return;
      code = editor.mountCode(host, source, value => { source = value; refresh(); }, save, execute);
      refresh();
      if (!root.hidden) code.focus();
    } catch { notify('编辑器未加载，请刷新页面重试'); }
    finally { loading = false; }
  }

  try { files = librarySchema.parse(JSON.parse(localStorage.getItem(libraryKey) ?? '[]')); }
  catch { notify('本地 Pine 脚本库读取失败'); }
  list();
  head.append(node('strong', 'Pine'), selector, name, dirty, action('保存', '保存版本 (⌘ / Ctrl + S)', save),
    action('删除', '删除当前本地版本', forget), submit, remove, close);
  info.append(message, summary, metrics, shortcut);
  root.append(head, host, info);
  document.body.append(root);

  return {
    toggle: () => root.hidden ? void open() : hide(),
    open,
    stageDraft(text: string) {
      if (!text.trim() || text.length > maxSource) return notify('Pine 草稿为空或过长');
      void open();
      replace(text, 'AI 草稿', true);
    },
    share: () => session.share(source),
    refresh,
    reset: () => session.reset(),
    destroy() {
      destroyed = true;
      session.reset();
      code?.destroy();
      spark?.destroy();
      root.remove();
    },
  };
}
