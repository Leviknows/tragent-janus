import type { DataProvider } from '@luxalgo/vela';
import en from '@luxalgo/vela/locales/en';
import zhHans from '@luxalgo/vela/locales/zh-Hans';
import { msg, registerLocale, type VelaMessageId } from '@luxalgo/vela/plugin';
import { VelaWorkspace } from '@luxalgo/vela/workspace';
import { generateJanusBars, toVelaBars } from '../fixtures';
import { clearStage, createBox, hasCjk, waitFrames, waitMs } from '../utils';

// Only gaps in the shipped Vela 0.11.5 catalog. Keep the source packs untouched.
const SUPPLEMENTAL_ZH_HANS = {
  'chart.axisButtons.percent': '百分比坐标',
  'chart.axisButtons.percentLetter': '％',

  'drawing.position.showProgress': '显示交易进度',
  'drawing.position.state.open': '{header}  ·  持仓中 {sign}{percent}%',
  'drawing.position.state.stopped': '{header}  ·  已止损 −{percent}%',
  'drawing.position.state.targetHit': '{header}  ·  已止盈 +{percent}%',
  'drawing.settings.unit': '{field}单位',
  'drawing.settings.unitPercent': '百分比',
  'drawing.settings.unitPoints': '点数',
  'drawing.settings.unitPrice': '价格',
  'drawing.settings.unitTicks': '跳数',

  'indicator.compare.color.tooltip': '对比品种的线条和价格轴标签的颜色。',
  'indicator.compare.lineStyle': '线型',
  'indicator.compare.lineStyle.dashed': '虚线',
  'indicator.compare.lineStyle.dotted': '点线',
  'indicator.compare.lineStyle.solid': '实线',
  'indicator.compare.lineStyle.tooltip': '对比品种的线条样式。',
  'indicator.compare.scale': '坐标',
  'indicator.compare.scale.newPane': '新窗格',
  'indicator.compare.scale.newScale': '新价格坐标',
  'indicator.compare.scale.same': '共用百分比坐标',
  'indicator.compare.scale.tooltip': '与主图共用百分比坐标、使用独立的价格坐标，或在新窗格中绘制。',
  'indicator.compare.source.tooltip': '从每根 K 线中选取的价格。',
  'indicator.compare.symbol': '品种',
  'indicator.compare.symbol.tooltip': '叠加到图表上进行对比的另一个品种。',
  'indicator.compare.title': '对比品种',

  'indicator.correlationCoefficient.bearColor': '负相关',
  'indicator.correlationCoefficient.bearColor.tooltip': '相关系数小于零时的线条和区域填充颜色。',
  'indicator.correlationCoefficient.bullColor': '正相关',
  'indicator.correlationCoefficient.bullColor.tooltip': '相关系数大于零时的线条和区域填充颜色。',
  'indicator.correlationCoefficient.length': '长度',
  'indicator.correlationCoefficient.length.tooltip': '计算皮尔逊相关系数所用的 K 线数量。',
  'indicator.correlationCoefficient.plot.cc': '相关性',
  'indicator.correlationCoefficient.shortTitle': '相关系数',
  'indicator.correlationCoefficient.symbol': '品种',
  'indicator.correlationCoefficient.symbol.tooltip': '选取另一个品种，计算其收盘价与图表品种收盘价的相关性。',
  'indicator.correlationCoefficient.title': '相关系数',
  'indicator.correlationCoefficient.zeroColor': '零线',
  'indicator.correlationCoefficient.zeroColor.tooltip': '零值参考线的颜色。',

  'indicator.correlationLog.bearColor': '负相关',
  'indicator.correlationLog.bearColor.tooltip': '相关系数小于零时的线条和底色。',
  'indicator.correlationLog.bullColor': '正相关',
  'indicator.correlationLog.bullColor.tooltip': '相关系数大于零时的线条和底色。',
  'indicator.correlationLog.instrument': '品种 1',
  'indicator.correlationLog.instrument.tooltip': '使用第一个品种的对数收益率计算相关性。',
  'indicator.correlationLog.instrument2': '品种 2',
  'indicator.correlationLog.instrument2.tooltip': '使用第二个品种的对数收益率计算相关性。',
  'indicator.correlationLog.length': '长度',
  'indicator.correlationLog.length.tooltip': '计算皮尔逊相关系数所用的样本数。每个样本是相邻两根 K 线之间的对数收益率。',
  'indicator.correlationLog.plot.corr': '相关性',
  'indicator.correlationLog.shortTitle': '对数收益相关性',
  'indicator.correlationLog.title': '对数收益率相关系数',
  'indicator.correlationLog.zeroColor': '零线',
  'indicator.correlationLog.zeroColor.tooltip': '零值参考线的颜色。',

  'indicator.ichimokuCloud.baseColor': '基准线',
  'indicator.ichimokuCloud.baseColor.tooltip': '基准线的颜色。',
  'indicator.ichimokuCloud.baseLength': '基准线周期',
  'indicator.ichimokuCloud.baseLength.tooltip': '基准线（Kijun-sen）的回看周期。基准线取该周期内最高价和最低价的中点。',
  'indicator.ichimokuCloud.bearCloudColor': '看跌云层',
  'indicator.ichimokuCloud.bearCloudColor.tooltip': '先行线 A 低于先行线 B 时的云层填充颜色。',
  'indicator.ichimokuCloud.bullCloudColor': '看涨云层',
  'indicator.ichimokuCloud.bullCloudColor.tooltip': '先行线 A 高于或等于先行线 B 时的云层填充颜色。',
  'indicator.ichimokuCloud.conversionColor': '转换线',
  'indicator.ichimokuCloud.conversionColor.tooltip': '转换线的颜色。',
  'indicator.ichimokuCloud.conversionLength': '转换线周期',
  'indicator.ichimokuCloud.conversionLength.tooltip': '转换线（Tenkan-sen）的回看周期。转换线取该周期内最高价和最低价的中点。',
  'indicator.ichimokuCloud.displacement': '位移周期',
  'indicator.ichimokuCloud.displacement.tooltip': '先行线 A 和 B 的前移周期。云层向未来移动（位移周期 − 1）根 K 线。',
  'indicator.ichimokuCloud.laggingColor': '迟行线',
  'indicator.ichimokuCloud.laggingColor.tooltip': '迟行线的颜色。',
  'indicator.ichimokuCloud.laggingLength': '迟行线周期',
  'indicator.ichimokuCloud.laggingLength.tooltip': '迟行线（Chikou Span）的回移周期。将收盘价向过去移动（周期 − 1）根 K 线后绘制。',
  'indicator.ichimokuCloud.plot.base': '基准线',
  'indicator.ichimokuCloud.plot.conversion': '转换线',
  'indicator.ichimokuCloud.plot.lagging': '迟行线',
  'indicator.ichimokuCloud.plot.spanA': '先行线 A',
  'indicator.ichimokuCloud.plot.spanB': '先行线 B',
  'indicator.ichimokuCloud.shortTitle': '一目云',
  'indicator.ichimokuCloud.spanAColor': '先行线 A',
  'indicator.ichimokuCloud.spanAColor.tooltip': '先行线 A 的颜色。',
  'indicator.ichimokuCloud.spanBColor': '先行线 B',
  'indicator.ichimokuCloud.spanBColor.tooltip': '先行线 B 的颜色。',
  'indicator.ichimokuCloud.spanBLength': '先行线 B 周期',
  'indicator.ichimokuCloud.spanBLength.tooltip': '先行线 B（Senkou Span B）的回看周期。先行线 B 取该周期内最高价和最低价的中点。',
  'indicator.ichimokuCloud.symbol': '其他品种',
  'indicator.ichimokuCloud.symbol.tooltip': '可选用其他品种计算云层。留空时使用图表品种。',
  'indicator.ichimokuCloud.title': '一目均衡表',

  'indicator.volatilityCloseToClose.color': '波动率线',
  'indicator.volatilityCloseToClose.color.tooltip': '波动率处于近期高位时的线条颜色。随着波动率下降，线条逐渐变为灰色。',
  'indicator.volatilityCloseToClose.daysPerYear': '每年交易日数',
  'indicator.volatilityCloseToClose.daysPerYear.tooltip': '一年中的交易日数，用于将方差年化。',
  'indicator.volatilityCloseToClose.length': '长度',
  'indicator.volatilityCloseToClose.length.tooltip': '计算样本方差所用的对数收益率个数。每个收益率由相邻两根 K 线的收盘价计算得出。',
  'indicator.volatilityCloseToClose.plot.vol': '波动率',
  'indicator.volatilityCloseToClose.shortTitle': '收盘价波动率',
  'indicator.volatilityCloseToClose.title': '波动率（收盘价法）',

  'ui.ai.actions.copied': '已复制',
  'ui.ai.attachments.remove': '移除 {name}',
  'ui.ai.codeBlock.copied': '已复制',
  'ui.ai.codeBlock.copy': '复制代码',
  'ui.ai.conversation.scrollToEnd': '滚动到最新消息',
  'ui.ai.loader.label': '加载中',
  'ui.ai.modelSelector.choose': '选择模型',
  'ui.ai.modelSelector.empty': '未找到模型。',
  'ui.ai.modelSelector.search': '搜索模型…',
  'ui.ai.modelSelector.title': '模型选择器',
  'ui.ai.promptInput.attach': '添加附件',
  'ui.ai.promptInput.placeholder': '有什么想问的？',
  'ui.ai.promptInput.retry': '重新发送',
  'ui.ai.promptInput.send': '发送',
  'ui.ai.promptInput.stop': '停止',
  'ui.ai.promptInput.working': '发送中',
  'ui.ai.reasoning.thinking': '思考中…',
  'ui.ai.reasoning.thought': '已思考几秒',
  'ui.ai.reasoning.thoughtFor': '已思考 {seconds} 秒',
  'ui.ai.reasoning.thoughtOne': '已思考 1 秒',
  'ui.ai.response.taskDone': '已完成',
  'ui.ai.response.taskTodo': '待办',
  'ui.ai.sources.many': '已使用 {count} 个来源',
  'ui.ai.sources.one': '已使用 1 个来源',
  'ui.ai.tool.completed': '已完成',
  'ui.ai.tool.error': '出错',
  'ui.ai.tool.errorLabel': '错误',
  'ui.ai.tool.parameters': '参数',
  'ui.ai.tool.pending': '等待中',
  'ui.ai.tool.result': '结果',
  'ui.ai.tool.running': '运行中',

  'widget.bottombar.all': '全部',
  'widget.bottombar.session.all': '全部时段',
  'widget.bottombar.session.extended': '延长交易时段',
  'widget.bottombar.session.regular': '常规交易时段',
  'widget.bottombar.sessionAll': '交易时段：常规时段（RTH）、延长时段（ETH）或全部时段（ALL）',
  'widget.comparePicker.placement.newPane': '新窗格',
  'widget.comparePicker.placement.newScale': '新价格坐标',
  'widget.comparePicker.placement.same': '共用百分比坐标',
  'widget.comparePicker.remove': '移除对比',
  'widget.comparePicker.search': '搜索要对比的品种…',
  'widget.comparePicker.title': '对比品种',
  'widget.moreDrawer.compare': '对比品种',
  'widget.timeframe.short.ticks': '{n}笔',
  'widget.timeframe.ticks': '{count, plural, one {{n} 笔成交} other {{n} 笔成交}}',
  'widget.topbar.compare': '对比或添加品种',
  'widget.topbar.fullscreen': '全屏',
  'widget.topbar.timeframeUnavailable': '此品种不支持该周期',
  'workspace.fullscreen.hint': '按 Esc 退出全屏',
  'workspace.keys.fullscreen': '切换全屏',
  'workspace.settings.allHours': '全部时段',
} satisfies Partial<Record<VelaMessageId, string>>;

// Use known names rather than exempting every all-caps English button.
const fixedTerms = new Set([
  'Bat', 'Butterfly', 'Crab', 'Cypher', 'Gartley', 'Shark', 'Camarilla', 'Hamming',
  'McGinley', 'Woodie', 'ALMA Sigma', 'SMMA (Wilder)', 'Wilder (RMA)', 'ROC %', 'TTM Squeeze',
  'Vela', 'vela', 'LuxAlgo', 'PineTS', 'Pine Script', 'Pine Script®', 'BINANCE', 'BTCUSDT',
  'Alt', 'Ctrl', 'Shift', 'Win', 'Esc', 'UTC', 'YTD', 'ETH', 'RTH', 'OTE', 'POC', 'VAH', 'VAL',
  ...'AC A/D ASI ADX −DI +DI ATR AO BOP BB CMF CHV CKS CMO CE CHOP CCI CRSI DPO DC EOM EMA FI'.split(' '),
  ...'GMMA HV KC KVO KST LRS LSMA MA MACD MI MFI MAC OBV SAR %B PPO PVT PVO RCI ROC RVGI RVI'.split(' '),
  ...'RMA RSI SMA SMI SMIE SEB %D %K TRIX TSI UO VIDYA VFI VI− VI+ VI VRVP VWAP %R ZLEMA'.split(' '),
]);

function isFixedTerm(text: string): boolean {
  return fixedTerms.has(text) || /^(?:MA [1-6]|[ALDMW]|\d+[smhHDWMYT]|UTC[+−-]\d+(?::\d+)?)$/.test(text);
}

function coverage(total: number, missing: number): number {
  return Number((((total - missing) / total) * 100).toFixed(2));
}

function auditCatalogs() {
  const keys = Object.keys(en.messages);
  const missingKeys = keys.filter((key) => !Object.hasOwn(zhHans.messages, key)).sort();
  const missingKeysByPrefix: Record<string, number> = {};
  for (const key of missingKeys) {
    const prefix = key.split('.', 1)[0] ?? key;
    missingKeysByPrefix[prefix] = (missingKeysByPrefix[prefix] ?? 0) + 1;
  }

  const terms = [];
  const formats = [];
  const untranslated = [];
  for (const [key, value] of Object.entries(en.messages)) {
    if (zhHans.messages[key] !== value) continue;
    // Ignore argument names and compact time formats such as "{n}h".
    const literal = value.replace(/\{\w+\}[smhHDWMYT]?/g, '');
    if (isFixedTerm(value)) terms.push({ key, value });
    else if (!/[a-z]/i.test(literal)) formats.push({ key, value });
    else untranslated.push({ key, value });
  }
  return {
    totalEnKeys: keys.length,
    totalZhKeys: Object.keys(zhHans.messages).length,
    missingCount: missingKeys.length,
    coveragePct: coverage(keys.length, missingKeys.length),
    missingKeysByPrefix,
    missingKeys,
    identicalToEnglishCount: terms.length + formats.length + untranslated.length,
    acronymOrNameCount: terms.length,
    acronymOrNameSample: terms.slice(0, 20),
    formatOnlyCount: formats.length,
    formatOnlySample: formats.slice(0, 5),
    untranslatedUiCount: untranslated.length,
    untranslatedUiSample: untranslated.slice(0, 20),
  };
}

function offlineProvider(): DataProvider {
  const bars = generateJanusBars('BTCUSDT', 160, 1001, 62_000);
  return {
    async getBars() { return toVelaBars(bars); },
    async listSymbols() { return [{ ticker: 'BTCUSDT', type: 'crypto' }]; },
  };
}

function visible(el: Element): boolean {
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.right > 0
    && rect.left < window.innerWidth && rect.top < window.innerHeight
    && el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
}

function auditAttribution(root: HTMLElement) {
  const marks = [...root.querySelectorAll<HTMLElement>('.vela-attribution, a[href*="vela" i]')];
  const mark = marks.find(visible) ?? marks[0];
  const rect = mark?.getBoundingClientRect();
  const hit = rect && document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
  return {
    found: Boolean(mark),
    visible: Boolean(mark && visible(mark) && hit && mark.contains(hit)),
    href: mark?.closest('a')?.href ?? null,
    text: mark?.getAttribute('aria-label') || mark?.title || mark?.textContent?.trim() || '',
    width: rect?.width ?? 0,
    height: rect?.height ?? 0,
  };
}

function executionLabel(value: string | null): boolean {
  if (!value) return false;
  const text = value.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[-_:.\s]+/g, ' ').trim();
  return /^(?:trade|trading|account|orders?|buy|sell|交易|订单|账户|帐户)$/i.test(text)
    || /\border (?:ticket|entry|panel|form|button|btn)\b/i.test(text)
    || /\b(?:place|submit|new|create|cancel|execute) (?:an? )?order\b/i.test(text)
    || /\b(?:account|trad(?:e|ing)|buy|sell) (?:button|btn|panel|ticket|execution|order|menu|balance)\b/i.test(text)
    || /\b(?:open|show|toggle|btn|button|panel) (?:account|trade|trading|orders?|buy|sell)$/i.test(text)
    || /下单|买入|卖出|开仓|平仓|提交订单|撤单|(?:交易|订单|账户|帐户)(?:按钮|面板)/.test(text);
}

function auditExecutionUi(root: HTMLElement) {
  const matches = [];
  // Include hidden controls. Match actions, not unrelated labels such as trading hours.
  for (const el of root.querySelectorAll<HTMLElement>('*')) {
    if (!(el instanceof HTMLElement)) continue;
    const candidates = [el.id, el.className, el.title, el.getAttribute('aria-label'), el.getAttribute('role')];
    for (const { name, value } of el.attributes) {
      if (name.startsWith('data-')) candidates.push(name.slice(5), value);
    }
    if (el.matches('button, input, select, a, [role], [tabindex]')) {
      candidates.push(el.textContent, el.getAttribute('value'), el.getAttribute('placeholder'));
    }
    const match = candidates.find(executionLabel);
    if (match) matches.push({ tag: el.localName, match, visible: visible(el) });
  }
  return { passed: matches.length === 0, count: matches.length, sample: matches.slice(0, 10) };
}

function visibleLabels(scope: Element | null): string[] {
  if (!scope) return [];
  const labels = new Set<string>();
  for (const el of [scope, ...scope.querySelectorAll('*')]) {
    if (!(el instanceof HTMLElement) || el.matches('.vela-sl-avatar') || !visible(el)) continue;
    const clip = el.closest('.vela-ip-list, .vela-dialog-body, .vela-ws-toolbar');
    if (clip) {
      const bounds = clip.getBoundingClientRect();
      const rect = el.getBoundingClientRect();
      if (rect.bottom <= bounds.top || rect.top >= bounds.bottom) continue;
    }
    // Read only direct text nodes so a toolbar never counts as one long label.
    const values = ['aria-label', 'title', 'data-tooltip', 'placeholder'].map((attr) => el.getAttribute(attr));
    for (const node of el.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) values.push(node.textContent);
    }
    for (const value of values) {
      const text = value?.trim().replace(/\s+/g, ' ');
      if (text && (hasCjk(text) || /[a-z]/i.test(text))) labels.add(text);
    }
  }
  return [...labels];
}

async function drawingTooltip(toolbar: HTMLElement | null) {
  const cell = toolbar?.querySelector('.vela-dtb-cell');
  if (!toolbar || !cell || !visible(cell)) return [];
  // Vela appends a plain text tooltip to the toolbar after a 700 ms mouse hover.
  const existing = new Set(toolbar.children);
  cell.dispatchEvent(new PointerEvent('pointerenter', { pointerType: 'mouse' }));
  try {
    await waitMs(750);
    return [...toolbar.children].filter((el) => !existing.has(el)).flatMap(visibleLabels);
  } finally {
    cell.dispatchEvent(new PointerEvent('pointerleave', { pointerType: 'mouse' }));
  }
}

async function sampleDialog(root: HTMLElement, trigger: string): Promise<string[]> {
  const button = [...root.querySelectorAll<HTMLButtonElement>(trigger)].find(visible);
  if (!button || button.disabled) return [];

  button.click();
  await waitFrames(2);
  await waitMs(120);
  const dialog = [...root.querySelectorAll<HTMLElement>('.vela-dialog')].find(visible);
  if (!dialog) return [];
  const labels = visibleLabels(dialog);
  dialog.querySelector<HTMLButtonElement>('.vela-dialog-close')?.click();
  await waitFrames(2);
  // The UI kit keeps the panel mounted during its exit animation.
  for (let i = 0; i < 20 && visible(dialog); i++) await waitMs(25);
  if (visible(dialog)) throw new Error('Vela dialog did not close after ' + trigger);
  return labels;
}

async function auditLabels(root: HTMLElement) {
  const toolbar = root.querySelector<HTMLElement>('.vela-ws-toolbar');
  const chrome = {
    topbar: visibleLabels(root.querySelector('.vela-widget-topbar')),
    drawingToolbar: visibleLabels(toolbar),
    drawingTooltip: await drawingTooltip(toolbar),
    bottombar: visibleLabels(root.querySelector('.vela-widget-bottombar')),
    mobileBar: visibleLabels(root.querySelector('.vela-mobilebar')),
    statusline: visibleLabels(root.querySelector('.vela-statusline')),
  };
  const picker = await sampleDialog(root, '.vela-widget-indicators, .vela-mb-indicators');
  const settings = await sampleDialog(root, '.vela-bb-settings, .vela-mb-settings');
  const labels = [...new Set([...Object.values(chrome).flat(), ...picker, ...settings])];
  const englishOnly = labels.filter((label) => !hasCjk(label) && /[a-z]/i.test(label)
    && !label.split(/\s*·\s*/).filter(Boolean).every(isFixedTerm));
  return {
    totalSampledLabels: labels.length,
    cjkLabelCount: labels.filter(hasCjk).length,
    englishOnlyNonAcronymCount: englishOnly.length,
    englishOnlySample: englishOnly.slice(0, 20),
    chrome,
    indicatorPickerSample: picker.slice(0, 20),
    settingsSample: settings.slice(0, 20),
  };
}

function topbarLabels(root: HTMLElement) {
  return {
    compare: root.querySelector('.vela-widget-compare')?.getAttribute('aria-label') ?? null,
    fullscreen: root.querySelector('.vela-widget-fullscreen')?.getAttribute('aria-label') ?? null,
  };
}

function spotChecks(ws: VelaWorkspace) {
  const keys: VelaMessageId[] = [
    'chart.attribution', 'chart.settings.chartSettings', 'drawing.toolbar.cursor',
    'widget.topbar.indicators', 'widget.indicatorPicker.search', 'widget.bottombar.chartSettings',
    'widget.topbar.compare', 'widget.topbar.fullscreen', 'workspace.fullscreen.hint',
    'indicator.ichimokuCloud.title', 'ui.ai.promptInput.send',
  ];
  return Object.fromEntries(keys.map((key) => [key, ws.i18n.t(msg(key, en.messages[key] ?? key))]));
}

export async function runGate1Locale(
  stage: HTMLElement,
  onCapture?: (name: string) => Promise<void>,
) {
  const shippedCoverage = auditCatalogs();
  clearStage(stage);
  const box = createBox(stage);
  const disposeShipped = registerLocale(zhHans);
  let disposePatch: (() => void) | undefined;
  let ws: VelaWorkspace | undefined;
  try {
    ws = new VelaWorkspace(box, {
      layout: false,
      symbol: 'BINANCE:BTCUSDT',
      timeframe: '1h',
      locale: 'zh-CN',
      theme: 'dark',
      animations: false,
      persist: false,
      bars: 160,
      providers: { binance: offlineProvider },
    });
    await ws.chart.ready();
    await waitFrames(4);
    await waitMs(150);

    const { root, chart, i18n } = ws;
    const formatting = {
      locale: i18n.locale,
      price: i18n.format.price(64250.5, { decimals: 2, grouping: true }),
      compact: i18n.format.compact(1_250_000),
      timeStamp: i18n.format.timeStamp(Date.UTC(2025, 0, 1, 14, 30), { timeZone: 'Asia/Shanghai' }),
    };
    const tradingExecutionUi = auditExecutionUi(root);
    const labels = await auditLabels(root);
    const attribution = auditAttribution(root);
    const before = topbarLabels(root);
    const shippedSpotChecks = spotChecks(ws);
    // ICU plural messages can render differently from their raw English templates.
    const probes = shippedCoverage.missingKeys.map((key) => {
      const message = msg(key, en.messages[key]!);
      return { message, fallback: i18n.t(message) };
    });
    await onCapture?.('gate1-zh-cn-workspace.png');

    disposePatch = registerLocale({ locale: 'zh-Hans', messages: SUPPLEMENTAL_ZH_HANS });
    let localeChanged = false;
    const unsubscribe = ws.on('locale:changed', ({ locale }) => { localeChanged = locale === 'zh-CN'; });
    ws.setLocale('zh-CN');
    await waitFrames(2);
    unsubscribe();

    const remaining = [];
    for (const { message, fallback } of probes) {
      const resolved = ws.i18n.t(message);
      if (!resolved.trim() || resolved === message.id || resolved === fallback || resolved === message.defaultMessage) {
        remaining.push({ key: message.id, fallback, resolved });
      }
    }
    const after = topbarLabels(root);
    const rerenderedInPlace = localeChanged && ws.root === root && box.contains(root) && ws.chart === chart
      && root.lang === 'zh-CN' && chart.i18n.locale === 'zh-CN'
      && after.compare === SUPPLEMENTAL_ZH_HANS['widget.topbar.compare']
      && after.fullscreen === SUPPLEMENTAL_ZH_HANS['widget.topbar.fullscreen']
      && auditAttribution(root).visible;
    return {
      shippedCoverage,
      attribution,
      tradingExecutionUi,
      labels,
      formatting,
      shippedSpotChecks,
      patch: {
        patchedResolvedCount: probes.length - remaining.length,
        stillMissingOrIdenticalCount: remaining.length,
        patchedCoveragePct: coverage(shippedCoverage.totalEnKeys, remaining.length),
        remainingSample: remaining.slice(0, 20),
        rerenderedInPlace,
        topbar: { before, after },
        spotChecks: spotChecks(ws),
      },
    };
  } finally {
    try {
      ws?.destroy();
    } finally {
      disposePatch?.();
      disposeShipped();
      box.remove();
    }
  }
}
