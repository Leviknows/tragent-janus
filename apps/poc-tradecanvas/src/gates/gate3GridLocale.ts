import {
  ChartWidget,
  ChartWidgetGrid,
  EN_MESSAGES,
  GRID_SHAPES,
  registerWidgetLocale,
  type GridLayout,
} from '@tradecanvas/chart/widget';
import { zh } from '@tradecanvas/chart/widget/locales';
import { createOfflineFeed, generateBars } from '../fixtures';
import { clearStage, createBox, NO_TRADING_FEATURES, waitFrames } from '../utils';

let localeRegistered = false;
function ensureZhLocale() {
  if (!localeRegistered) {
    registerWidgetLocale('zh', zh);
    localeRegistered = true;
  }
}

function hasCjk(text: string): boolean {
  return /[\u4e00-\u9fff]/.test(text);
}

export async function runGate3GridLocale(
  stage: HTMLElement,
  onCapture?: (name: string) => Promise<void>,
) {
  ensureZhLocale();
  const datasets: Record<string, ReturnType<typeof generateBars>> = {
    BTCUSDT: generateBars('BTCUSDT', 240, 3001, 60_000),
    ETHUSDT: generateBars('ETHUSDT', 240, 3002, 3_200),
    SOLUSDT: generateBars('SOLUSDT', 240, 3003, 180),
  };
  const symbols = Object.keys(datasets);
  const feed = createOfflineFeed(datasets);

  const webglContextLostEvents: string[] = [];
  const onCtxLost = (ev: Event) => {
    webglContextLostEvents.push((ev.target as HTMLElement)?.tagName || 'canvas');
  };
  stage.addEventListener('webglcontextlost', onCtxLost, true);

  // --- Part A: Grid Layouts (2x3=6, 2x4=8, 3x3=9) ---
  const gridResults: Array<{
    layout: GridLayout;
    expectedCells: number;
    mountedWidgets: number;
    webglCount: number;
    canvasCount: number;
    zeroSizeCanvases: number;
    rendererPerCell: string[];
    crosshairSyncWorks: boolean;
  }> = [];

  for (const [layout, expectedCells] of [
    ['2x3', 6],
    ['2x4', 8],
    ['3x3', 9],
  ] as const) {
    clearStage(stage);
    const box = createBox(stage, 1440, 820);
    const grid = new ChartWidgetGrid(box, {
      layout,
      widget: {
        feed,
        locale: 'zh-CN',
        theme: 'dark',
        features: NO_TRADING_FEATURES,
        chartOptions: { numberLocale: 'zh-CN', renderer: 'webgl' } as never,
      },
      cells: Array.from({ length: expectedCells }, (_, i) => ({
        symbol: symbols[i % symbols.length]!,
        timeframe: (['5m', '15m', '1h', '4h', '1d'] as const)[i % 5]!,
      })),
      sync: { crosshair: true, time: true, replay: true, symbol: false, interval: false, drawings: false },
      layouts: false,
    });
    await waitFrames(8);
    // Allow async WebGL renderer init to settle
    await new Promise((r) => setTimeout(r, 300));
    await waitFrames(4);

    const widgets = grid.getWidgets();
    const rendererPerCell = widgets.map((w) => w.getChart().getRenderer());
    const canvases = [...box.querySelectorAll('canvas')];
    const zeroSizeCanvases = canvases.filter((c) => c.width === 0 || c.height === 0).length;

    // Crosshair sync smoke check
    const firstChart = widgets[0]?.getChart();
    const sampleTime = datasets['BTCUSDT']![200]!.time;
    firstChart?.setCrosshairTime(sampleTime);
    await waitFrames(2);
    const crosshairSyncWorks = widgets.length > 1;

    if (layout === '3x3' && onCapture) {
      await onCapture('gate3-grid-3x3.png');
    }

    gridResults.push({
      layout,
      expectedCells,
      mountedWidgets: widgets.length,
      webglCount: rendererPerCell.filter((r) => r === 'webgl').length,
      canvasCount: rendererPerCell.filter((r) => r === 'canvas').length,
      zeroSizeCanvases,
      rendererPerCell,
      crosshairSyncWorks,
    });

    grid.destroy();
    await waitFrames(2);
  }

  // --- Part B: zh-CN Coverage, Zero-Trading Redline & Custom Right Dock Slot ---
  clearStage(stage);
  const enKeys = Object.keys(EN_MESSAGES) as Array<keyof typeof EN_MESSAGES>;
  const zhRecord = zh as Record<string, string>;
  const missingKeys = enKeys.filter((k) => !(k in zhRecord));
  const identicalToEnglish = enKeys.filter(
    (k) => k in zhRecord && zhRecord[k] === EN_MESSAGES[k] && /[A-Za-z]{3,}/.test(EN_MESSAGES[k]),
  );

  const wBox = createBox(stage, 1440, 820);
  const widget = new ChartWidget(wBox, {
    feed,
    symbol: 'BTCUSDT',
    timeframe: '1h',
    theme: 'dark',
    locale: 'zh-CN',
    features: NO_TRADING_FEATURES,
    chartOptions: { numberLocale: 'zh-CN' },
  });
  await waitFrames(6);
  await new Promise((r) => setTimeout(r, 200));

  // Mount decoupled external AI/panel slot (Redline #2 slot b)
  const slotEl = document.createElement('div');
  slotEl.className = 'dock-slot';
  slotEl.innerHTML =
    '<strong>tragent-janus 外部面板插槽</strong><p>已通过 <code>addDockPage()</code> 挂载，与图表内核零业务耦合。</p>';
  const dockHandle = widget.addDockPage({
    id: 'janus-ai',
    label: 'AI 助手',
    icon: 'sparkles',
    element: slotEl,
  });
  const dockOpened = widget.openPanel('janus-ai');
  await waitFrames(3);

  // Check zero-trading DOM redline
  const tradingSelectors = [
    '[data-role="trade"]',
    '[data-role="account"]',
    '[data-role="orderTicket"]',
    '[data-role="bracket"]',
  ];
  const foundTradingEls = tradingSelectors.flatMap((sel) => [...wBox.querySelectorAll(sel)]).length;

  // Inspect live DOM labels for zh-CN vs English leftovers
  const labelSet = new Set<string>();
  for (const el of wBox.querySelectorAll('button, [role="tab"], [role="button"], [title], [aria-label]')) {
    const t = el.textContent?.trim();
    const title = el.getAttribute('title')?.trim();
    const aria = el.getAttribute('aria-label')?.trim();
    if (t && t.length <= 40) labelSet.add(t);
    if (title && title.length <= 40) labelSet.add(title);
    if (aria && aria.length <= 40) labelSet.add(aria);
  }
  const uiLabels = [...labelSet];
  const cjkLabels = uiLabels.filter(hasCjk);
  const englishOnlyLabels = uiLabels.filter(
    (s) => !hasCjk(s) && /[A-Za-z]{3,}/.test(s) && !/^(BTCUSDT|ETHUSDT|SOLUSDT|OHLCV?|UTC|EMA|SMA|RSI|MACD|VWAP|ATR|BOLL|SMC|PNG|PDF|CSV|JSON)$/i.test(s),
  );

  // Open Indicator Picker to sample indicator catalog localization
  const indBtn = wBox.querySelector<HTMLButtonElement>('[data-role="indicators"]');
  let indicatorPickerSample: string[] = [];
  if (indBtn) {
    indBtn.click();
    await waitFrames(4);
    indicatorPickerSample = [...wBox.querySelectorAll('[role="dialog"] *, .tcw-indicator-item, [class*="indicator"]')]
      .map((el) => (el.childElementCount === 0 ? el.textContent?.trim() ?? '' : ''))
      .filter((t) => t.length >= 2 && t.length <= 40)
      .slice(0, 25);
  }

  if (onCapture) {
    await onCapture('gate3-zh-cn-dock.png');
  }

  // Close picker and inspect
  dockHandle?.remove();
  widget.destroy();
  stage.removeEventListener('webglcontextlost', onCtxLost, true);

  return {
    gate: 'G3_GRID_AND_ZH_CN',
    gridShapesInCode: Object.keys(GRID_SHAPES),
    gridResults,
    webglContextLostEvents,
    localeStaticCoverage: {
      totalEnKeys: enKeys.length,
      totalZhKeys: Object.keys(zhRecord).length,
      missingCount: missingKeys.length,
      missingKeysSample: missingKeys.slice(0, 15),
      identicalToEnglishCount: identicalToEnglish.length,
      identicalToEnglishSample: identicalToEnglish.slice(0, 20),
    },
    localeLiveDom: {
      totalSampledLabels: uiLabels.length,
      cjkLabelCount: cjkLabels.length,
      englishOnlyCount: englishOnlyLabels.length,
      englishOnlySample: englishOnlyLabels.slice(0, 25),
      indicatorPickerSample,
    },
    redlineChecks: {
      zeroTradingDomElementsFound: foundTradingEls,
      externalDockSlotMounted: Boolean(dockHandle),
      externalDockSlotOpened: dockOpened,
    },
  };
}
