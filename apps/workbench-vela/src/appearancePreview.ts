import { Vela, VELA_THEMES } from '@tragent-janus/adapter-vela';
import type { Appearance } from './appearance';

// The preview is an isolated chart, with no feed, studies or owner drawings.
const candles = Array.from({ length: 72 }, (_, i) => {
  const price = (n: number) => 100 + Math.sin(n * .39) * 3 + Math.sin(n * 1.8) + n * .07;
  const open = price(i);
  const close = price(i + 1);
  return {
    time: Date.UTC(2026, 0, 1, i), open, close,
    high: Math.max(open, close) + .42, low: Math.min(open, close) - .36, volume: 0,
  };
});

export function createAppearancePreview(host: HTMLElement) {
  let view: Vela | undefined;
  let theme: Appearance['theme'] | undefined;
  let applied = '';
  host.className = 'jt-chart-preview';
  host.setAttribute('aria-label', '交互式外观预览');
  return {
    show(next: Appearance['theme'], config: Appearance['config']) {
      if (!view) {
        theme = next;
        view = new Vela(host, {
          data: candles, timeframe: '1h', theme: VELA_THEMES[next], volume: false,
          nativeBackend: 'canvas2d', drawings: false, animations: false, locale: 'zh-CN',
        });
      }
      if (theme !== next) {
        theme = next;
        view.setTheme(VELA_THEMES[next]);
        applied = '';
      }
      const fingerprint = JSON.stringify(config);
      if (fingerprint !== applied) {
        view.renderer.applyConfig(config);
        applied = fingerprint;
      }
    },
    hide() {
      view?.destroy();
      view = undefined;
      applied = '';
    },
  };
}
