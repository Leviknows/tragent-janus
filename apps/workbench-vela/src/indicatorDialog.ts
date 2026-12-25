import { Dialog, registerIcon, registerWidgetAction, type VelaAdapter } from '@tragent-janus/adapter-vela';
import type { CanonicalIndicatorRequest } from '@tragent-janus/protocol';

export type IndicatorPreviewKind =
  | 'vegas' | 'ma' | 'bands' | 'vwap' | 'oscillator' | 'macd' | 'atr' | 'volume' | 'trend' | 'bars';

export interface CanonicalStudyMeta {
  id: string;
  name: string;
  shortName: string;
  aliases: readonly string[];
  category: 'trend' | 'momentum' | 'volatility' | 'volume';
  pane: 'price' | 'separate';
  description: string;
  paramsSummary: string;
  previewKind: IndicatorPreviewKind;
  request: CanonicalIndicatorRequest;
}

export const CANONICAL_STUDY_CATALOG: readonly CanonicalStudyMeta[] = [
  {
    id: 'vegas', name: 'Vegas 隧道', shortName: 'Vegas', aliases: ['Vegas', 'EMA Tunnel', '维加斯', '隧道'],
    category: 'trend', pane: 'price', previewKind: 'vegas', request: { kind: 'vegas' },
    description: '对照快线与双均线通道，观察趋势方向和回撤深度。当前快照提供前三条均线，576、676 为扩展参考。',
    paramsSummary: 'EMA 12 / 144 / 169 / 576 / 676',
  },
  {
    id: 'ema-20', name: 'EMA 20 指数均线', shortName: 'EMA20', aliases: ['EMA', 'EMA20', '均线', 'Moving Average'],
    category: 'trend', pane: 'price', previewKind: 'ma', request: { kind: 'ema', params: { period: 20 } },
    description: '给近期收盘价更高权重，平滑短期波动，观察价格相对均线的偏离。',
    paramsSummary: '周期 20 · 收盘价',
  },
  {
    id: 'boll', name: 'BOLL 布林带', shortName: 'BOLL', aliases: ['BOLL', 'Bollinger', '布林', '通道'],
    category: 'volatility', pane: 'price', previewKind: 'bands', request: { kind: 'boll' },
    description: '以简单均线为中轨，按标准差绘制上下轨。带宽随波动放大或收窄。',
    paramsSummary: '周期 20 · 标准差倍数 2',
  },
  {
    id: 'vwap', name: 'VWAP 成交量加权均价', shortName: 'VWAP', aliases: ['VWAP', 'Volume Weighted', '加权均价'],
    category: 'volume', pane: 'price', previewKind: 'vwap', request: { kind: 'vwap' },
    description: '按成交量加权累计每根 K 线的典型价格，展示日内成交重心的变化。',
    paramsSummary: 'UTC 日内锚定 · 每日 00:00 重置',
  },
  {
    id: 'rsi-14', name: 'RSI 14 相对强弱', shortName: 'RSI14', aliases: ['RSI', 'RSI14', '强弱', '超买超卖'],
    category: 'momentum', pane: 'separate', previewKind: 'oscillator', request: { kind: 'rsi', params: { period: 14 } },
    description: '比较近期平均涨幅与跌幅，用 0 到 100 的读数显示涨跌动量的相对强弱。',
    paramsSummary: 'Wilder 平滑 14 · 超买 70 / 超卖 30',
  },
  {
    id: 'macd', name: 'MACD 指数平滑异同', shortName: 'MACD', aliases: ['MACD', 'DIF', 'DEA', '红绿柱'],
    category: 'momentum', pane: 'separate', previewKind: 'macd', request: { kind: 'macd' },
    description: '对比快慢均线之差与信号线。柱体显示两线间距，便于观察动量增减。',
    paramsSummary: '快线 / 慢线 / 信号线 · 12 / 26 / 9',
  },
  {
    id: 'atr-14', name: 'ATR 14 平均真实波幅', shortName: 'ATR14', aliases: ['ATR', 'ATR14', '波幅', '波动率'],
    category: 'volatility', pane: 'separate', previewKind: 'atr', request: { kind: 'atr', params: { period: 14 } },
    description: '结合当根高低价和前收盘价，平滑包含跳空的真实波幅，衡量波动大小。',
    paramsSummary: 'Wilder 平滑 14',
  },
];

export const INDICATOR_FAVS_STORAGE_KEY = 'janus:vela-indicator-favs';

export interface IndicatorDialogDeps {
  getAdapter: () => VelaAdapter;
  getHost: () => HTMLElement;
  getSelectedCanonical: () => readonly CanonicalIndicatorRequest[];
  toggleCanonical: (request: CanonicalIndicatorRequest) => Promise<void> | void;
  onNativeChanged?: () => void;
}

export interface IndicatorDialogHandle {
  open(favoritesOnly?: boolean): void;
  close(): void;
  isOpen(): boolean;
  sync(): void;
  destroy(): void;
}

const categories = { trend: '趋势', momentum: '动量', volatility: '波动率', volume: '成交量', other: '其他' };
type Category = keyof typeof categories;
type Chart = ReturnType<VelaAdapter['getChart']>;
type NativeInfo = Awaited<ReturnType<Chart['availableNativeIndicators']>>[number];
type NativeStudy = Omit<CanonicalStudyMeta, 'request' | 'shortName' | 'category'> & {
  source: 'native';
  category: Category;
};
type Study = (CanonicalStudyMeta & { source: 'canonical' }) | NativeStudy;

const canonicals = CANONICAL_STUDY_CATALOG.map(meta => ({ ...meta, source: 'canonical' as const }));

function matches(req: CanonicalIndicatorRequest, study: CanonicalIndicatorRequest): boolean {
  const period = study.params?.period;
  return req.kind === study.kind && (!period || (req.params?.period ?? period) === period);
}

// Vela localizes titles, and some type keys (e.g. "rsi") omit the English name.
const searchAliases: Record<string, string> = {
  vegas: 'Vegas Tunnel', sma: 'Simple Moving Average 简单均线', ema: 'Exponential Moving Average 指数均线',
  rma: 'Smoothed Moving Average 平滑均线', zlema: 'Zero-Lag Exponential Moving Average',
  vidya: 'Variable Index Dynamic Average', lsma: 'Least Squares Moving Average',
  'moving-average': 'MA 均线', 'ma-envelope': 'Moving Average Envelope', 'guppy-multiple-moving-average': 'GMMA',
  boll: 'Bollinger Bands', 'bollinger-bands': 'BB BOLL 布林带', 'percent-b': 'Bollinger Bands %B',
  bandwidth: 'Bollinger Bands Width', 'keltner-channels': 'KC', 'donchian-channels': 'DC',
  vwap: 'Volume Weighted Average Price 成交量加权均价', vpvr: 'Visible Range Volume Profile VRVP',
  rsi: 'Relative Strength Index 相对强弱', macd: 'Moving Average Convergence Divergence DIF DEA 指数平滑异同',
  atr: 'Average True Range 平均真实波幅', 'average-true-range': 'ATR', 'average-directional-index': 'ADX',
  'parabolic-sar': 'PSAR', 'williams-percent-r': 'Williams %R', 'commodity-channel-index': 'CCI',
  'money-flow-index': 'MFI', 'rate-of-change': 'ROC', 'awesome-oscillator': 'AO', 'ultimate-oscillator': 'UO',
  'true-strength-index': 'TSI', 'chande-momentum-oscillator': 'CMO', 'detrended-price-oscillator': 'DPO',
  'standard-deviation': 'StdDev', 'historical-volatility': 'HV', 'on-balance-volume': 'OBV',
  'chaikin-money-flow': 'CMF', 'accumulation-distribution': 'ADL', 'ease-of-movement': 'EOM',
  'price-volume-trend': 'PVT', 'klinger-oscillator': 'KVO', ppo: 'Percentage Price Oscillator',
  pvo: 'Percentage Volume Oscillator', 'pivot-points': 'Pivot Points Standard Pivots', 'smi-ergodic': 'SMI Ergodic Oscillator',
  'linear-regression-slope': 'LRS', 'moving-average-channel': 'MAC', 'standard-error-bands': 'SEB',
  'volatility-index': 'Vol Index', 'chandelier-exit': 'CE', 'chande-kroll-stop': 'CKS',
  'stochastic-rsi': 'Stoch RSI', 'connors-rsi': 'CRSI', 'know-sure-thing': 'KST',
  'relative-vigor-index': 'RVGI', 'relative-volatility-index': 'RVI', 'balance-of-power': 'BOP',
  'rank-correlation-index': 'RCI', 'vortex-indicator': 'VI', 'volatility-ohlc': 'Vol OHLC',
  'volatility-close-to-close': 'Vol Close-to-Close', 'volatility-zero-trend': 'Volatility Zero Trend Close-to-Close Vol Zero Trend',
  'chaikin-volatility': 'CHV', 'mass-index': 'MI', 'standard-error': 'StdErr', 'force-index': 'FI',
  'volume-oscillator': 'Vol Osc', '52-week-high-low': '52W H/L', 'williams-fractal': 'Fractals', 'correlation-coefficient': 'CC',
};

function normalize(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[\s._/-]+/g, '');
}

export function indicatorMatch(text: string, query: string): [number, number] | undefined {
  const needle = normalize(query);
  const start = normalize(text).indexOf(needle);
  if (!needle || start < 0) return;
  let pos = 0, from = 0, count = 0;
  for (const char of text) {
    if (count <= start) from = pos;
    pos += char.length;
    count += normalize(char).length;
    if (count >= start + needle.length) return [from, pos];
  }
}

function matchedTerm(study: Study, query: string) {
  const type = study.source === 'canonical' ? study.request.kind : study.id;
  const terms = [study.name, study.id, ...study.aliases];
  if (Object.hasOwn(searchAliases, type)) terms.push(searchAliases[type]!);
  return terms.find(term => normalize(term).includes(query));
}

const movingAverage = /^(ema|sma|wma|hma|vwma|dema|tema|rma|ma)\d*$|ma$|movingaverage|vidya/;
const trendOverlay = /ichimoku|supertrend|psar|parabolicsar|zigzag|alligator|fractal|chandelier|krollstop/;

function nativeCategory(key: string): Category {
  // Test volatility before "vol", and avoid matching MACD as a moving average.
  if (/^(atr|natr|hv|kc|bb)|boll|keltner|stddev|standard(deviation|error)|volatility|truerange/.test(key) ||
      /choppiness|squeeze|bandwidth|percentb|massindex|ulcerindex/.test(key)) return 'volatility';
  if (/^(vol|obv|cmf|vwap|adl|eom|pvt|kvo|vp|pvo)|volume|chaikin|accumulationdistribution/.test(key) ||
      /easeofmovement|forceindex|klinger|intradayintensity/.test(key)) return 'volume';
  if (movingAverage.test(key) || trendOverlay.test(key) ||
      /^ma(envelope|channel)|adx|directionalindex|aroon|linreg|linearregression|donchian|trendstrength|vortex/.test(key)) return 'trend';
  if (/rsi|macd|stoch|cci|commoditychannel|mfi|moneyflow|^roc|rateofchange|mom|williams|^(ao|uo|tsi|kdj|cmo|dpo|ppo)/.test(key) ||
      /fisher|oscillator|trix|truestrength|smi|schaff|coppock|vigor|balanceofpower|elder|knowsurething/.test(key)) return 'momentum';
  return 'other';
}

function nativePreview(key: string, category: Category): IndicatorPreviewKind {
  if (key === 'vwap') return 'vwap';
  if (/^(macd|ppo|pvo)$/.test(key)) return 'macd';
  if (/^(bb|boll|bollingerbands|kc|standarderrorbands|maenvelope)$|keltner|donchian|movingaveragechannel/.test(key)) return 'bands';
  if (movingAverage.test(key)) return 'ma';
  if (trendOverlay.test(key) || /^volatilityindex$|pivot|weekhighlow|price$/.test(key)) return 'trend';
  if (/^(vol|volume|vp|vpvr)$/.test(key)) return 'volume';
  if (/^n?atr|truerange/.test(key)) return 'atr';
  if (/awesome|accelerator|squeeze|histogram|^ao$/.test(key) || category === 'volume') return 'bars';
  return 'oscillator';
}

const nativeDescriptions: Record<IndicatorPreviewKind, string> = {
  ma: '沿价格走势绘制均线，便于比较不同阶段的价格重心。',
  bands: '将上下轨叠加到价格上，观察通道的宽度与价格在通道中的位置。',
  vwap: '按成交量计算加权平均价格，展示成交重心。',
  trend: '将参考线或标记叠加在 K 线上，观察价格走势和关键位置。',
  vegas: '通过多组均线对照不同周期的趋势。',
  oscillator: '将指标曲线与上方同一时段的价格对照，观察读数的高低和转折。',
  macd: '对照指标线、信号线和柱体，观察两线的收敛与发散。',
  atr: '平滑包含跳空的真实波幅，衡量近期价格波动的大小。',
  volume: '在价格图中展示成交量分布，便于对照成交活跃度与价格变化。',
  bars: '在独立窗格中对照各时段读数，观察变化幅度。',
};

function nativeStudy({ type, title, multiInstance }: NativeInfo): NativeStudy {
  const key = normalize(type.split('.').at(-1)!);
  const category = nativeCategory(key);
  const previewKind = nativePreview(key, category);
  return {
    source: 'native', id: type, name: title || type, aliases: [], category, previewKind,
    pane: ['ma', 'bands', 'vwap', 'trend', 'volume'].includes(previewKind) ? 'price' : 'separate',
    description: nativeDescriptions[previewKind],
    paramsSummary: multiInstance ? '使用 Vela 默认参数，添加后可在图例中调整。' : '使用 Vela 默认参数。',
  };
}

function nativeParams(chart: Chart, study: NativeStudy): string {
  const instances = chart.indicators().filter(handle => handle.nativeType === study.id);
  if (instances.length > 1) return `已加载 ${instances.length} 组参数，移除时会同时移除全部实例。`;
  const [handle] = instances;
  if (!handle?.inputs?.length) return study.paramsSummary;
  const values = handle.inputValues();
  const summary = handle.inputs.filter(input => input.type === 'int' || input.type === 'float')
    .slice(0, 3).map(input => input.title + ' ' + (values[input.key] ?? input.defval)).join(' · ');
  return summary || '可在图例中查看和调整参数。';
}

function toggleNative(adapter: VelaAdapter, type: string) {
  const context = adapter.getWidgetContext();
  const chart = context?.chart ?? adapter.getChart();
  const instances = chart.indicators().filter(handle => handle.nativeType === type);
  if (!instances.length) {
    if (context?.addNativeIndicator) context.addNativeIndicator(type);
    else chart.addNativeIndicator(type);
    return;
  }
  for (const handle of instances) {
    // Vela 0.11.5 exposes removal on the handle.
    if ('removeIndicator' in chart && typeof chart.removeIndicator === 'function') chart.removeIndicator(handle.id);
    else handle.remove();
  }
}

const paths = {
  indicators: 'M1.5 10.5 5.4 5l3.1 3.5 5.8-6M1.5 13.5h13M2 7V5m5 6V9.5m5-2v3',
  search: 'M11.5 7a4.8 4.8 0 1 1-9.6 0 4.8 4.8 0 0 1 9.6 0ZM10.3 10.5l3.8 3.8',
  clear: 'M3.5 3.5l9 9m0-9-9 9',
  star: 'M8 1.5 10 5.6l4.6.7-3.3 3.2.8 4.6L8 12l-4.1 2.1.8-4.6-3.3-3.2 4.6-.7Z',
  chart: 'M2 2v11.5h12M4.5 9l3-3.5L10 8l4-5',
  stack: 'M8 1.5 14.5 5 8 8.5 1.5 5ZM1.5 8 8 11.5 14.5 8M1.5 11 8 14.5l6.5-3.5',
  grid: 'M2 2h4.5v4.5H2zM9.5 2H14v4.5H9.5zM2 9.5h4.5V14H2zM9.5 9.5H14V14H9.5z',
  trend: 'M1.5 12 6 7.5l3 2.8L14.5 4M10 4h4.5v4.5',
  momentum: 'M1 8h3l2.5-6L10 14l2.2-6H15',
  volatility: 'M1.5 5q3-4 6.5 0t6.5 0m-13 6q3-4 6.5 0t6.5 0',
  volume: 'M2 13.5v-3m4 3v-9m4 9v-6m4 6v-11',
  other: 'M2 8h1m4.5 0h1M13 8h1',
  plus: 'M3 8h10M8 3v10',
  minus: 'M3 8h10',
};

function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
  return node;
}

function icon(name: keyof typeof paths) {
  const node = svg('svg', {
    viewBox: '0 0 16 16', width: 16, height: 16, fill: 'none', stroke: 'currentColor',
    'stroke-width': 1.4, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
  });
  node.append(svg('path', { d: paths[name] }));
  return node;
}

export function registerIndicatorsSlotOverride(onOpen: () => void): () => void {
  // The icon registry takes serialized SVG. Register the slot before mounting the workspace.
  registerIcon('janus-indicators', new XMLSerializer().serializeToString(icon('indicators')));
  return registerWidgetAction({
    id: 'indicators', target: 'topbar', align: 'left', label: '指标', icon: 'janus-indicators', run: () => onOpen(),
  });
}

// Illustrative shapes only. No quotes, snapshots or indicator calculations are used for previews.
function preview(kind: IndicatorPreviewKind, large = false) {
  const node = svg('svg', {
    class: large ? 'janus-id-preview' : 'janus-id-thumb',
    viewBox: large ? '0 0 320 150' : '0 0 240 110', 'aria-hidden': 'true',
  });
  const plot = svg('g', { fill: 'none', 'stroke-linejoin': 'round', 'stroke-linecap': 'round' });
  if (large) plot.setAttribute('transform', 'scale(1.33333 1.36364)');
  node.append(plot);
  const line = (d: string, stroke: string, width = 2, opacity = 1) => {
    const path = svg('path', { d, stroke, 'stroke-width': width, opacity });
    plot.append(path);
    return path;
  };
  const area = (d: string, fill: string, opacity: number) => plot.append(svg('path', { d, fill, opacity }));
  const up = 'var(--vela-up, #22b795)';
  const down = 'var(--vela-down, #f26171)';
  const blue = '#4298f5';
  const gold = '#e8a33c';
  const purple = '#a181f9';
  line('M0 27.5H240M0 55H240M0 82.5H240M40 0V110M80 0V110M120 0V110M160 0V110M200 0V110', 'currentColor', 0.8, 0.09);

  if (kind === 'oscillator') {
    area('M0 32H240V78H0Z', purple, 0.1);
    line('M0 32H240M0 78H240', purple, 1, 0.8).setAttribute('stroke-dasharray', '4 4');
    line('M0 71 7 64 13 69 24 47 31 55 42 31 48 38 55 19 64 26 71 21 80 48 88 41 101 65 107 55 116 81 122 74 128 91 136 79 145 82 154 61 164 64 174 36 182 48 190 31 198 39 204 28 211 55 217 49 227 69 240 51', purple);
  } else if (kind === 'atr') {
    const curve = 'M0 84 8 76 14 78 20 70 27 75 37 65 48 67 54 55 61 59 72 42 78 47 86 33 98 43 106 40 117 59 124 53 133 67 145 72 151 69 167 78 176 68 183 73 193 53 199 57 208 29 214 35 222 18 232 35 240 39';
    area(curve + 'V110H0Z', down, 0.12);
    line(curve, down);
  } else if (kind === 'macd' || kind === 'bars' || kind === 'volume') {
    const volume = kind === 'volume';
    const heights = volume
      ? [24, 43, 29, 34, 46, 59, 47, 70, 86, 44, 63, 31, 26, 38, 59, 40, 73, 28, 39, 19, 65, 56, 29, 46, 74, 53, 41, 60, 37, 42]
      : [-6, -12, -9, -4, 6, 12, 18, 19, 14, 9, 6, -4, -11, -19, -24, -22, -15, -11, -3, 4, 13, 17, 21, 18, 14, 9, 3, -5, -9, -3];
    heights.forEach((height, i) => {
      const rising = volume ? i % 5 < 3 : height > 0;
      line(`M${4 + 8 * i} ${volume ? 100 : 55}v${-height * (kind === 'bars' ? 1.7 : 1)}`,
        rising ? up : down, 5.6, 0.76).setAttribute('stroke-linecap', 'butt');
    });
    if (kind === 'macd') {
      line('M0 58C30 85 39 15 68 18S101 94 137 91 167 25 191 25 214 64 240 59', blue);
      line('M0 52C32 69 46 32 69 32S110 78 137 76 166 43 192 40 218 58 240 55', gold);
    }
  } else {
    const closes = [71, 65, 79, 68, 74, 61, 48, 53, 44, 32, 38, 26, 40, 48, 43, 55, 61, 50, 66, 60,
      72, 63, 54, 61, 50, 38, 44, 29, 34, 26, 44, 51, 46, 54, 41, 45, 31, 35, 21, 26];
    closes.forEach((close, i) => {
      const x = 3 + 6 * i;
      const open = (closes[i - 1] ?? 78) + i % 5 - 2;
      const color = open > close ? up : down;
      line(`M${x} ${Math.min(open, close) - 3 - i % 7}V${Math.max(open, close) + 3 + i % 4}`, color, 1.2, 0.8);
      line(`M${x} ${open}V${close}`, color, 3.6, 0.84).setAttribute('stroke-linecap', 'butt');
    });
    const average = 'M0 79C41 81 47 35 75 40S105 74 135 61 161 29 184 38 215 51 240 31';
    if (kind === 'bands') {
      const upper = 'M0 57C38 66 44 9 71 12S104 47 131 38 160 6 187 14 206 35 240 9';
      const lower = 'M240 58C200 83 202 67 184 62S162 74 135 85 94 71 71 61 43 97 0 96';
      area(upper + 'L' + lower.slice(1) + 'Z', blue, 0.09);
      line(upper, blue, 1.65);
      line(lower, blue, 1.65);
      line(average, gold, 1.5);
    } else if (kind === 'vegas') {
      const tunnel = 'M0 63C58 67 51 51 96 54S159 48 240 39';
      line(tunnel, '#ee8c37', 1.8);
      line(tunnel, purple, 1.8).setAttribute('transform', 'translate(0 7)');
      line(average, '#ee65aa');
    } else if (kind === 'vwap') {
      line('M0 74Q22 73 36 64T68 48C86 47 94 52 120 55S171 48 186 47 218 46 240 42', '#82bb34', 2.4);
    } else if (kind === 'trend') {
      line('M0 91H32V73H45V64H57V54H80M141 77H157V61H169V53H188M215 64H226V49H240', up, 2.5);
      line('M81 26H91V34H105V41H140M189 29H201V34H214', down, 2.5);
    } else {
      line(average, gold, 2.4);
    }
  }
  return node;
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string) {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(className: string, label?: string) {
  const node = element('button', className);
  node.type = 'button';
  if (label) node.setAttribute('aria-label', label);
  return node;
}

function badge(study: Study) {
  return element('span', 'janus-id-badge is-' + study.source, study.source === 'canonical' ? '后端权威' : 'Vela 内置');
}

// The same type (e.g. MACD) can be selected or starred independently in both catalogs.
function keyOf(study: Study): string {
  return study.source + ':' + study.id;
}

function readKeys(key: string): Set<string> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    if (Array.isArray(saved)) return new Set(saved.filter(key => typeof key === 'string'));
  } catch { /* Keep the dialog usable without storage. */ }
  return new Set();
}

type Section = 'recent' | 'on_chart' | 'favorites' | 'canonical_all' | 'native_all' | `native_${Category}`;

export function createIndicatorDialog(deps: IndicatorDialogDeps): IndicatorDialogHandle {
  let dialog: Dialog | undefined;
  let opened = false;
  let destroyed = false;
  let chart: Chart | undefined;
  let unsubscribe: (() => void)[] = [];
  let revision = 0;
  let pending = false;
  let loading = false;
  let natives: NativeStudy[] = [];
  const favorites = readKeys(INDICATOR_FAVS_STORAGE_KEY);
  const recentKey = 'janus:vela:indicators-recent:v1';
  let recent = [...readKeys(recentKey)].slice(0, 12);
  let renderedQuery = '';
  const active = new Set<string>();
  let section: Section = 'canonical_all';
  let cards: ReturnType<typeof makeCard>[] = [];
  let selected: Study | undefined;

  const root = element('div', 'janus-indicator-dialog');
  const searchBar = element('div', 'janus-id-search-bar');
  const search = element('input', 'janus-id-search');
  search.type = 'search';
  search.placeholder = '搜索指标、别名或缩写…';
  search.setAttribute('aria-label', '搜索指标');
  search.autocomplete = 'off';
  search.spellcheck = false;
  const clear = button('janus-id-clear', '清空搜索');
  clear.append(icon('clear'));
  searchBar.append(icon('search'), search, clear);

  const grid = element('div', 'janus-id-grid');
  const nav = element('nav', 'janus-id-nav');
  nav.setAttribute('aria-label', '指标分类');
  const sections = new Map<Section, { label: string; item: HTMLButtonElement; count: HTMLElement }>();
  function navItem(id: Section, label: string, symbol: keyof typeof paths) {
    const item = button('janus-id-nav-item', label);
    item.dataset.category = id;
    const count = element('span', 'janus-id-count');
    item.append(icon(symbol), label, count);
    item.onclick = () => {
      section = id;
      search.value = '';
      resetResults();
    };
    sections.set(id, { label, item, count });
    nav.append(item);
  }
  nav.append(element('h3', 'janus-id-group', '我的'));
  navItem('on_chart', '图表已加载', 'chart');
  navItem('favorites', '收藏夹', 'star');
  navItem('recent', '最近添加', 'chart');
  nav.append(element('h3', 'janus-id-group', '后端权威 (Janus)'));
  navItem('canonical_all', '全部权威指标', 'stack');
  nav.append(element('h3', 'janus-id-group', 'Vela 内置 (客户端)'));
  navItem('native_all', '全部内置', 'grid');
  for (const key of Object.keys(categories) as Category[]) navItem(`native_${key}`, categories[key], key);

  const center = element('section', 'janus-id-cards');
  const heading = element('h2', 'janus-id-section-title');
  heading.setAttribute('aria-live', 'polite');
  const cardGrid = element('div', 'janus-id-card-grid');
  const empty = element('p', 'janus-id-empty');
  center.append(heading, cardGrid, empty);

  const detail = element('aside', 'janus-id-detail');
  detail.setAttribute('aria-label', '指标详情');
  const info = element('div', 'janus-id-info');
  const params = element('p', 'janus-id-params');
  const error = element('p', 'janus-id-error');
  error.setAttribute('role', 'alert');
  const actions = element('div', 'janus-id-actions');
  const primary = button('janus-id-primary-btn');
  const favorite = button('janus-id-fav-btn');
  actions.append(primary, favorite);
  detail.append(info, error, actions);
  grid.append(nav, center, detail);

  const footer = element('div', 'janus-id-footer');
  const hints = element('div', 'janus-id-hints');
  for (const [keys, label] of [[['↑', '↓'], '浏览'], [['↵'], '添加/移除'], [['F'], '收藏'], [['Esc'], '关闭']] as const) {
    if (hints.childElementCount) hints.append(' · ');
    for (const key of keys) hints.append(element('kbd', 'janus-id-key', key));
    hints.append(label);
  }
  const summary = element('span', 'janus-id-summary');
  footer.append(hints, summary);
  root.append(searchBar, grid, footer);

  function makeCard(study: Study) {
    const card = element('article', 'janus-id-card');
    card.dataset.indicatorId = study.id;
    card.dataset.source = study.source;
    const pick = button('janus-id-card-select');
    pick.title = study.name;
    const title = element('span', 'janus-id-card-title', study.name);
    const term = renderedQuery && matchedTerm(study, renderedQuery);
    const match = term && indicatorMatch(term, renderedQuery);
    if (match && term) {
      const [from, to] = match;
      title.replaceChildren(term.slice(0, from), element('mark', '', term.slice(from, to)), term.slice(to));
      if (term !== study.name) title.append(' · ' + study.name);
    }
    const meta = element('span', 'janus-id-card-meta');
    const status = element('span', 'janus-id-status');
    meta.append(badge(study), status);
    pick.append(preview(study.previewKind), title, meta);
    const star = button('janus-id-card-fav', '收藏 ' + study.name);
    star.append(icon('star'));
    card.append(pick, star);
    card.onclick = () => select(study);
    card.ondblclick = () => { void toggle(study); };
    star.onclick = event => {
      event.stopPropagation();
      toggleFavorite(study);
    };
    star.ondblclick = event => event.stopPropagation();
    const key = keyOf(study);
    function update() {
      const chosen = selected === study;
      const added = active.has(key);
      card.classList.toggle('is-selected', chosen);
      card.classList.toggle('is-active', added);
      status.hidden = !added;
      status.textContent = added ? '已添加' : '';
      pick.tabIndex = star.tabIndex = chosen ? 0 : -1;
      pick.setAttribute('aria-pressed', String(chosen));
      star.setAttribute('aria-pressed', String(favorites.has(key)));
      star.title = favorites.has(key) ? '取消收藏' : '收藏';
    }
    return { card, pick, study, key, update };
  }

  function renderInfo() {
    info.replaceChildren();
    info.scrollTop = 0;
    if (!selected) {
      info.append(element('p', 'janus-id-empty', '选择指标查看详情'));
      return;
    }
    const pills = element('div', 'janus-id-pills');
    pills.append(
      badge(selected),
      element('span', 'janus-id-pill', categories[selected.category]),
      element('span', 'janus-id-pill', selected.pane === 'price' ? '主图叠加' : '独立副图'),
    );
    const boundary = selected.source === 'canonical'
      ? '由 market-core 计算并强绑定 snapshotVersion，与 AI / MCP 读取完全一致。'
      : 'Vela 客户端内置可视化指标（client_visual），不作为 MCP 权威读数来源。';
    info.append(
      preview(selected.previewKind, true),
      element('h2', 'janus-id-detail-title', selected.name), pills,
      element('p', 'janus-id-description', selected.description), params,
      element('p', 'janus-id-boundary', boundary),
    );
  }

  function renderActions() {
    actions.hidden = !selected;
    if (!selected) return;
    const key = keyOf(selected);
    const added = active.has(key);
    const starred = favorites.has(key);
    params.textContent = selected.source === 'native' && added && chart
      ? nativeParams(chart, selected) : selected.paramsSummary;
    primary.disabled = pending && selected.source === 'canonical';
    primary.classList.toggle('is-active', added);
    primary.replaceChildren(icon(added ? 'minus' : 'plus'), added ? '从图表移除' : '添加到图表');
    favorite.setAttribute('aria-pressed', String(starred));
    favorite.replaceChildren(icon('star'), starred ? '已收藏' : '收藏');
  }

  function select(study: Study | undefined) {
    if (selected !== study || !study) {
      selected = study;
      error.textContent = '';
      renderInfo();
    }
    for (const card of cards) card.update();
    renderActions();
  }

  function render() {
    const all = [...canonicals, ...natives];
    const query = normalize(search.value);
    clear.hidden = !search.value;
    const groups: Record<Section, Study[]> = {
      canonical_all: canonicals, native_all: natives, native_trend: [], native_momentum: [],
      native_volatility: [], native_volume: [], native_other: [],
      on_chart: all.filter(item => active.has(keyOf(item))),
      recent: recent.flatMap(id => all.filter(study => keyOf(study) === id)),
      favorites: all.filter(item => favorites.has(keyOf(item))),
    };
    for (const item of natives) groups[`native_${item.category}`].push(item);
    for (const [id, { item, count }] of sections) {
      const current = !query && section === id;
      item.classList.toggle('is-selected', current);
      item.setAttribute('aria-pressed', String(current));
      count.textContent = String(groups[id].length);
    }
    const visible = query ? all.filter(study => matchedTerm(study, query)) : groups[section];
    heading.replaceChildren(query ? '搜索结果' : sections.get(section)!.label,
      element('span', 'janus-id-count', String(visible.length)));
    summary.textContent = `${canonicals.length} 权威 · ${natives.length} 内置`;
    empty.hidden = !!visible.length;
    empty.textContent = loading ? '正在加载内置指标…' : query ? '未找到匹配指标，请尝试其他名称或缩写。'
      : section === 'recent' ? '添加过的指标会显示在这里。'
      : section === 'favorites' ? '点击指标卡片上的星标即可收藏。'
      : section === 'on_chart' ? '图表尚未加载指标。' : '此分类暂无可用指标。';

    // Preserve the actual click targets across selection, live updates and double clicks.
    const focused = cardGrid.contains(document.activeElement);
    if (query !== renderedQuery || visible.length !== cards.length || visible.some((study, i) =>
      cards[i]?.key !== keyOf(study) || cards[i]?.study.name !== study.name)) {
      renderedQuery = query;
      cards = visible.map(makeCard);
      cardGrid.replaceChildren(...cards.map(item => item.card));
    }
    const current = selected && keyOf(selected);
    const next = cards.find(item => item.key === current) ?? cards[0];
    select(next?.study);
    if (focused && !cardGrid.contains(document.activeElement)) (next?.pick ?? search).focus();
  }

  function resetResults() {
    selected = undefined;
    error.textContent = '';
    cardGrid.scrollTop = 0;
    render();
  }

  function toggleFavorite(study: Study) {
    const key = keyOf(study);
    if (!favorites.delete(key)) favorites.add(key);
    try { localStorage.setItem(INDICATOR_FAVS_STORAGE_KEY, JSON.stringify([...favorites])); }
    catch { /* Keep favorites in memory for this session. */ }
    render();
  }

  function refreshActive() {
    if (!chart) return;
    const requests = deps.getSelectedCanonical();
    const types = new Set(chart.indicators().map(handle => handle.nativeType));
    active.clear();
    for (const study of canonicals) {
      if (requests.some(req => matches(req, study.request))) active.add(keyOf(study));
    }
    for (const study of natives) {
      if (types.has(study.id)) active.add(keyOf(study));
    }
    render();
  }

  function detachChart() {
    revision++;
    for (const off of unsubscribe) off();
    unsubscribe = [];
    chart = undefined;
    natives = [];
  }

  async function loadCatalog(current: Chart, ticket: number) {
    const failure = '无法加载内置指标，请重新打开指标库。';
    let available: NativeInfo[];
    try {
      available = await current.availableNativeIndicators();
    } catch {
      if (revision !== ticket) return;
      natives = [];
      loading = false;
      refreshActive();
      error.textContent = failure;
      return;
    }
    if (revision !== ticket) return;
    if (error.textContent === failure) error.textContent = '';
    natives = available.filter(item => !item.type.startsWith('janus.') && item.supported !== false).map(nativeStudy);
    loading = false;
    refreshActive();
  }

  function sync() {
    if (!opened) return;
    const adapter = deps.getAdapter();
    // Widget actions target the focused cell. The adapter's primary can be a different chart.
    const current = adapter.getWidgetContext()?.chart ?? adapter.getChart();
    if (current !== chart) {
      detachChart();
      chart = current;
      unsubscribe = chart.on ? [
        chart.on('indicator:added', refreshActive), chart.on('indicator:removed', refreshActive),
        chart.on('indicator:inputs', renderActions), chart.on('market:changed', sync),
      ] : [];
    }
    loading = !natives.length;
    refreshActive();
    void loadCatalog(current, ++revision);
  }

  async function toggle(study: Study) {
    if (!opened || !chart || (study.source === 'canonical' && pending)) return;
    const key = keyOf(study);
    const adding = !active.has(key);
    error.textContent = '';
    try {
      if (study.source === 'canonical') {
        pending = true;
        renderActions();
        await deps.toggleCanonical(study.request);
      } else {
        toggleNative(deps.getAdapter(), study.id);
        deps.onNativeChanged?.();
      }
      if (adding) {
        recent = [key, ...recent.filter(id => id !== key)].slice(0, 12);
        try { localStorage.setItem(recentKey, JSON.stringify(recent)); }
        catch { /* Session only. */ }
      }
    } catch (reason) {
      if (opened && selected === study) {
        error.textContent = reason instanceof Error && reason.message ? reason.message : '更新指标失败，请重试。';
      }
    } finally {
      if (study.source === 'canonical') pending = false;
      sync();
    }
  }

  search.oninput = resetResults;
  clear.onclick = () => {
    search.value = '';
    resetResults();
    search.focus();
  };
  primary.onclick = () => { if (selected) void toggle(selected); };
  favorite.onclick = () => { if (selected) toggleFavorite(selected); };

  function onKeyDown(event: KeyboardEvent) {
    if (event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
    const { key, target } = event;
    if (key === '/' && target !== search) {
      event.preventDefault();
      search.focus();
      search.select();
      return;
    }
    if (!selected) return;
    const step = key === 'ArrowDown' || key === 'ArrowRight' ? 1
      : key === 'ArrowUp' || key === 'ArrowLeft' ? -1 : 0;
    if (step) {
      if (target === search && search.value && (key === 'ArrowLeft' || key === 'ArrowRight')) return;
      event.preventDefault();
      const index = cards.findIndex(card => card.study === selected);
      const next = cards[(index + step + cards.length) % cards.length]!;
      select(next.study);
      next.pick.focus({ preventScroll: true });
      next.card.scrollIntoView({ block: 'nearest' });
    } else if (target !== search || key === 'Enter') {
      if (key === 'Enter') {
        if (target instanceof HTMLButtonElement && !target.classList.contains('janus-id-card-select')) return;
        event.preventDefault();
        if (!event.repeat) void toggle(selected);
      } else if (key === 'f' || key === 'F') {
        event.preventDefault();
        if (!event.repeat) toggleFavorite(selected);
      }
    }
  }

  function closed() {
    if (!opened) return;
    opened = false;
    detachChart();
  }

  function open(favoritesOnly = false) {
    if (destroyed) return;
    const host = deps.getHost();
    if (!dialog || dialog.positioner.parentElement !== host) {
      closed();
      dialog?.destroy();
      const instance = new Dialog({
        title: '指标库', host, closeOnInteractOutside: true, flush: true, align: 'center',
        className: 'janus-id-panel', initialFocusEl: () => search,
        content: body => body.append(root),
        onOpenChange: open => { if (!open && dialog === instance) closed(); },
      });
      dialog = instance;
      dialog.panel.append(element('style', 'janus-id-style', styles));
      dialog.panel.addEventListener('keydown', onKeyDown);
    }
    if (!opened) {
      // Dialog.show() queues its state transition. Render synchronously for initial focus.
      opened = true;
      search.value = '';
      section = favoritesOnly ? 'favorites' : 'canonical_all';
      selected = undefined;
      error.textContent = '';
      cardGrid.scrollTop = 0;
      dialog.show();
    }
    sync();
  }

  return {
    open, sync,
    isOpen: () => opened,
    close() {
      closed();
      dialog?.hide();
    },
    destroy() {
      destroyed = true;
      closed();
      dialog?.destroy();
      dialog = undefined;
      root.replaceChildren();
      cards = [];
    },
  };
}

// Keep the layout with the dialog and inherit the active workspace's palette.
const styles = `
@layer janusIndicators {
  .janus-id-panel {
    box-sizing: border-box; width: 1080px; height: 680px; min-width: 0;
    max-width: calc(100% - 24px); max-height: calc(100% - 24px);
  }
  .janus-indicator-dialog {
    --id-edge: var(--vela-border, var(--janus-edge));
    --id-muted: var(--vela-fg-muted, var(--janus-muted));
    --id-accent: var(--vela-accent-bright, var(--janus-accent));
    --id-tint: color-mix(in srgb, var(--id-accent) 12%, transparent);
    --id-hover: var(--vela-hover, var(--janus-tint));
    --id-bg: var(--vela-surface-sunken, var(--janus-graphite));
    container: janus-id / inline-size; flex: 1; min-height: 0; display: flex; flex-direction: column;
    font-size: 13px; line-height: 1.45; font-variant-numeric: tabular-nums;
  }
  .janus-id-card mark { color: var(--id-accent); background: var(--id-tint); border-radius: 2px; }
  .janus-indicator-dialog * { box-sizing: border-box; scrollbar-width: thin; scrollbar-color: var(--id-edge) transparent; }
  .janus-indicator-dialog :is(h2,h3,p) { margin: 0; }
  .janus-indicator-dialog :is(button,input) {
    font: inherit; color: inherit; background: none; border: 0; margin: 0; padding: 0; min-width: 0;
  }
  .janus-indicator-dialog button { cursor: pointer; border-radius: 6px; }
  .janus-indicator-dialog button:focus-visible { outline: 2px solid var(--id-accent); outline-offset: -2px; }
  .janus-indicator-dialog button:disabled { cursor: wait; opacity: .55; }
  .janus-indicator-dialog [hidden] { display: none; }
  .janus-id-search-bar, .janus-id-footer, .janus-id-card-meta, .janus-id-pills, .janus-id-hints,
  .janus-id-nav-item, .janus-id-section-title, .janus-id-actions, .janus-id-actions button {
    display: flex; align-items: center; gap: 8px;
  }
  .janus-id-search-bar { padding: 0 18px; height: 49px; flex: none; border-bottom: 1px solid var(--id-edge); color: var(--id-muted); }
  .janus-id-search-bar:focus-within { color: var(--id-accent); }
  .janus-id-search-bar .janus-id-search { color: var(--vela-fg-bright, var(--janus-ink)); flex: 1; outline: none; height: 100%; font-size: 14px; }
  .janus-id-search::placeholder { color: var(--id-muted); }
  .janus-id-search::-webkit-search-cancel-button { display: none; }
  .janus-id-clear, .janus-id-card-fav { display: grid; place-items: center; width: 28px; height: 28px; }
  .janus-id-grid { display: grid; grid-template-columns: 184px minmax(0, 1fr) 306px; min-height: 0; flex: 1; }
  .janus-id-nav, .janus-id-info, .janus-id-card-grid { overflow: auto; overscroll-behavior: contain; min-height: 0; }
  .janus-id-nav { padding: 0 10px 12px; border-right: 1px solid var(--id-edge); }
  .janus-id-nav .janus-id-group { padding: 17px 10px 6px; color: var(--id-muted); font-size: 11.5px; font-weight: 550; }
  .janus-id-nav .janus-id-nav-item { padding: 9px 10px; width: 100%; white-space: nowrap; }
  .janus-id-count, .janus-id-summary { color: var(--id-muted); font-size: 12px; font-weight: 450; }
  .janus-id-nav-item .janus-id-count { margin-left: auto; }
  .janus-indicator-dialog :is(.janus-id-clear,.janus-id-nav-item,.janus-id-fav-btn):hover { background: var(--id-hover); }
  .janus-id-nav .janus-id-nav-item.is-selected { color: var(--id-accent); background: var(--id-tint); font-weight: 600; }
  .janus-id-nav-item.is-selected .janus-id-count { color: inherit; }
  .janus-id-cards, .janus-id-detail { display: flex; flex-direction: column; min-height: 0; min-width: 0; }
  .janus-id-cards .janus-id-section-title { padding: 14px 16px 12px; font-size: 14px; font-weight: 600; }
  .janus-id-card-grid {
    display: grid; grid-template-columns: repeat(auto-fill,minmax(min(100%,164px),1fr)); gap: 12px;
    align-content: start; padding: 0 16px 16px; scroll-padding: 6px;
  }
  .janus-id-card {
    position: relative; min-width: 0; border-radius: 9px; border: 1px solid var(--id-edge);
    background: var(--vela-surface-elev, var(--janus-surface));
  }
  .janus-id-card:hover { border-color: var(--id-muted); }
  .janus-id-card.is-selected { border-color: var(--id-accent); box-shadow: 0 0 0 1px var(--id-accent) inset; background: var(--id-tint); }
  .janus-id-card .janus-id-card-select { display: block; width: 100%; padding: 3px 3px 9px; text-align: left; border-radius: inherit; }
  .janus-id-thumb, .janus-id-preview { display: block; width: 100%; background: var(--id-bg); border-radius: 6px; }
  .janus-id-thumb { max-height: 98px; }
  .janus-id-card-title { display: block; margin: 7px 7px 5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
  .janus-id-card-meta { margin: 0 7px; gap: 5px; flex-wrap: wrap; }
  .janus-id-badge, .janus-id-pill, .janus-id-status {
    font-size: 11px; font-weight: 500; line-height: 18px; border-radius: 4px; padding: 0 5px;
    white-space: nowrap; background: color-mix(in srgb, currentColor 10%, transparent);
  }
  .janus-id-badge.is-canonical { color: var(--id-accent); }
  .janus-id-badge.is-native { color: var(--janus-owner, #5aa8ed); }
  .janus-id-status { color: var(--janus-live, var(--vela-up)); }
  .janus-id-pill { color: var(--id-muted); }
  .janus-id-card .janus-id-card-fav {
    position: absolute; top: 7px; right: 7px; color: var(--id-muted);
    background: color-mix(in srgb, var(--vela-surface, var(--janus-surface)) 90%, transparent);
  }
  .janus-id-card .janus-id-card-fav:hover, .janus-indicator-dialog :is(.janus-id-card-fav,.janus-id-fav-btn)[aria-pressed=true] { color: var(--janus-warn, #e4ab44); }
  .janus-indicator-dialog :is(.janus-id-card-fav,.janus-id-fav-btn)[aria-pressed=true] svg { fill: currentColor; }
  .janus-id-detail { border-left: 1px solid var(--id-edge); }
  .janus-id-info { flex: 1; padding: 18px; overflow-wrap: anywhere; }
  .janus-id-preview { border: 1px solid var(--id-edge); border-radius: 8px; }
  .janus-id-info .janus-id-detail-title { margin: 15px 0 8px; font-size: 17px; font-weight: 600; line-height: 1.35; }
  .janus-id-pills { flex-wrap: wrap; gap: 6px; }
  .janus-id-info .janus-id-description { margin: 16px 0 9px; line-height: 1.65; }
  .janus-id-params, .janus-id-boundary { color: var(--id-muted); font-size: 12px; }
  .janus-id-info .janus-id-boundary { margin-top: 16px; border-top: 1px solid var(--id-edge); padding-top: 12px; line-height: 1.65; }
  .janus-id-detail .janus-id-error { margin: 4px 18px; overflow: auto; max-height: 72px; color: var(--vela-danger, #ef6172); font-size: 12px; overflow-wrap: anywhere; }
  .janus-id-error:empty { display: none; }
  .janus-id-actions { padding: 10px 18px 18px; }
  .janus-id-actions button { justify-content: center; height: 36px; border: 1px solid var(--id-edge); padding: 0 10px; font-weight: 550; white-space: nowrap; }
  .janus-id-actions .janus-id-primary-btn {
    flex: 1; color: var(--id-accent); background: var(--id-tint);
    border-color: color-mix(in srgb,currentColor 42%,transparent);
  }
  .janus-id-actions .janus-id-primary-btn.is-active { color: var(--vela-danger, #ef6172); background: color-mix(in srgb,currentColor 10%,transparent); }
  .janus-id-actions .janus-id-primary-btn:enabled:hover { background: color-mix(in srgb,currentColor 21%,transparent); }
  .janus-id-footer { border-top: 1px solid var(--id-edge); padding: 10px 18px; font-size: 12px; color: var(--id-muted); justify-content: space-between; }
  .janus-id-hints { gap: 6px; }
  .janus-id-key { font: inherit; font-size: 11px; min-width: 19px; text-align: center; border: 1px solid var(--id-edge); padding: 0 4px; border-radius: 4px; }
  .janus-indicator-dialog .janus-id-empty { padding: 30px 16px; text-align: center; color: var(--id-muted); }
  @container janus-id (max-width: 880px) {
    .janus-id-grid { grid-template-columns: minmax(0, 1fr) 275px; grid-template-rows: auto minmax(0, 1fr); }
    .janus-id-nav { grid-column: 1 / -1; display: flex; border: 0; border-bottom: 1px solid var(--id-edge); padding: 6px; }
    .janus-id-nav .janus-id-nav-item { width: auto; flex: none; }
    .janus-id-nav .janus-id-group { display: none; }
    .janus-id-card-grid { grid-template-columns: repeat(2,minmax(0,1fr)); gap: 8px; padding: 0 10px 10px; }
  }
  @container janus-id (max-width: 620px) {
    .janus-id-grid { grid-template-columns: minmax(0,1fr); grid-template-rows: auto minmax(0,1fr) 44%; }
    .janus-id-detail { border-left: 0; border-top: 1px solid var(--id-edge); }
    .janus-id-info { padding: 12px; }
    .janus-id-preview { float: right; width: 32%; margin-left: 8px; }
    .janus-id-info .janus-id-detail-title { margin-top: 0; font-size: 14px; }
    .janus-id-info .janus-id-description { clear: both; margin-top: 10px; }
    .janus-id-actions { padding: 8px 12px; }
    .janus-id-hints { display: none; }
    .janus-id-footer { padding: 5px 12px; justify-content: end; }
  }
  @media (max-width: 640px) {
    .janus-id-panel { max-width: 100%; max-height: 100%; width: 100%; height: 100%; border-radius: 0; }
  }
}
`;
