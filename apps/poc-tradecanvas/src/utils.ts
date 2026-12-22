import type { WidgetFeatures } from '@tradecanvas/chart/widget';

export const NO_TRADING_FEATURES: WidgetFeatures = {
  accountPanel: false,
  orderTicket: false,
  tradeButtons: false,
  bracketOrders: false,
  'toolbar.trade': false,
  'toolbar.bracketOrders': false,
  'toolbar.accountPanel': false,
  'menu.chart.order': false,
  'menu.chart.orderTicket': false,
  'menu.drawing.order': false,
};

export function waitFrames(count = 2): Promise<void> {
  return new Promise((resolve) => {
    let remaining = count;
    const step = () => {
      remaining -= 1;
      if (remaining <= 0) resolve();
      else requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
}

export function clearStage(stage: HTMLElement): void {
  stage.innerHTML = '';
}

export function createBox(stage: HTMLElement, width?: number, height?: number): HTMLDivElement {
  const el = document.createElement('div');
  el.style.width = width ? `${width}px` : '100%';
  el.style.height = height ? `${height}px` : '100%';
  el.style.position = 'relative';
  stage.appendChild(el);
  return el;
}

export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number((sorted[idx] ?? 0).toFixed(2));
}

export function summarizeMs(samples: readonly number[]) {
  if (samples.length === 0) return { p50: 0, p95: 0, max: 0, avg: 0 };
  const sum = samples.reduce((a, b) => a + b, 0);
  return {
    p50: percentile(samples, 50),
    p95: percentile(samples, 95),
    max: Number(Math.max(...samples).toFixed(2)),
    avg: Number((sum / samples.length).toFixed(2)),
  };
}
