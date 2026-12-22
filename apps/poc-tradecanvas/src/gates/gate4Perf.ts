import { Chart, type OHLCBar } from '@tradecanvas/chart';
import { generateBars } from '../fixtures';
import { clearStage, createBox, summarizeMs, waitFrames } from '../utils';

function probeWebGL2() {
  const canvas = document.createElement('canvas');
  const gl = canvas.getContext('webgl2');
  if (!gl) return { supported: false as const };
  const ext = gl.getExtension('WEBGL_debug_renderer_info');
  return {
    supported: true as const,
    renderer: gl.getParameter(gl.RENDERER) as string,
    vendor: gl.getParameter(gl.VENDOR) as string,
    unmaskedRenderer: ext ? (gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) as string) : null,
    unmaskedVendor: ext ? (gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) as string) : null,
    maxTextureSize: gl.getParameter(gl.MAX_TEXTURE_SIZE) as number,
  };
}

function seedDrawings(chart: Chart, bars: OHLCBar[], count: number) {
  for (let i = 0; i < count; i++) {
    const a = Math.floor((i / count) * (bars.length - 40)) + 10;
    const b = Math.min(bars.length - 1, a + 20);
    chart.addDrawing({
      type: i % 2 === 0 ? 'trendLine' : 'horizontalLine',
      anchors:
        i % 2 === 0
          ? [
              { time: bars[a]!.time, price: bars[a]!.low },
              { time: bars[b]!.time, price: bars[b]!.high },
            ]
          : [{ time: bars[a]!.time, price: bars[a]!.close }],
      style: { color: i % 3 === 0 ? '#3b82f6' : '#f59e0b', lineWidth: 1.5, lineStyle: 'solid' },
    });
  }
}

async function benchMode(
  stage: HTMLElement,
  mode: 'canvas' | 'webgl',
  barCount: number,
  switchCount: number,
) {
  clearStage(stage);
  const btc = generateBars('BTCUSDT', barCount, 4001, 60_000);
  const eth = generateBars('ETHUSDT', barCount, 4002, 3_200);
  const box = createBox(stage, 1280, 680);
  const chart = new Chart(box, { theme: 'dark', width: 1280, height: 680 });
  const actualMode = await chart.setRenderer(mode);
  chart.setData(btc);
  chart.addIndicator('ema', { period: 12 });
  chart.addIndicator('ema', { period: 144 });
  chart.addIndicator('rsi', { period: 14 }, 'bottom');
  seedDrawings(chart, btc, 20);
  await waitFrames(4);

  const canvasEls = [...box.querySelectorAll('canvas')];
  const backingInfo = canvasEls.slice(0, 3).map((c) => {
    const rect = c.getBoundingClientRect();
    return {
      cssW: Math.round(rect.width),
      cssH: Math.round(rect.height),
      bufW: c.width,
      bufH: c.height,
      ratio: rect.width > 0 ? Number((c.width / rect.width).toFixed(2)) : 0,
    };
  });

  // Symbol switch latency (setData -> next painted rAF)
  const switchMs: number[] = [];
  for (let i = 0; i < switchCount; i++) {
    const next = i % 2 === 0 ? eth : btc;
    const t0 = performance.now();
    chart.setData(next);
    await waitFrames(1);
    switchMs.push(performance.now() - t0);
  }

  // 90-frame zoom/pan animation loop
  const frameDeltas: number[] = [];
  const totalFrames = 90;
  const minT = btc[0]!.time;
  const maxT = btc[btc.length - 1]!.time;
  const spanTotal = maxT - minT;
  await waitFrames(2);
  let lastT = performance.now();
  for (let f = 0; f < totalFrames; f++) {
    const progress = f / totalFrames;
    const windowRatio = 0.15 + 0.55 * Math.abs(Math.sin(progress * Math.PI * 2));
    const winSpan = spanTotal * windowRatio;
    const maxStart = maxT - winSpan;
    const start = minT + maxStart * (0.2 + 0.6 * progress);
    chart.setVisibleRange(start, start + winSpan);
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const now = performance.now();
    frameDeltas.push(now - lastT);
    lastT = now;
  }

  const totalLoopMs = frameDeltas.reduce((a, b) => a + b, 0);
  const fps = totalLoopMs > 0 ? Number(((frameDeltas.length / totalLoopMs) * 1000).toFixed(1)) : 0;
  const droppedOver16 = frameDeltas.filter((d) => d > 16.7).length;
  const droppedOver33 = frameDeltas.filter((d) => d > 33.3).length;

  chart.destroy();

  return {
    requestedMode: mode,
    actualMode,
    barCount,
    backingInfo,
    symbolSwitch: summarizeMs(switchMs),
    zoomPan90Frames: {
      fps,
      frameDeltaMs: summarizeMs(frameDeltas),
      droppedOver16_7ms: droppedOver16,
      droppedOver33_3ms: droppedOver33,
    },
  };
}

export async function runGate4Perf(stage: HTMLElement) {
  const glInfo = probeWebGL2();
  const dpr = window.devicePixelRatio;
  const results = [
    await benchMode(stage, 'canvas', 2_000, 20),
    await benchMode(stage, 'webgl', 2_000, 20),
    await benchMode(stage, 'canvas', 5_000, 10),
    await benchMode(stage, 'webgl', 5_000, 10),
  ];

  return {
    gate: 'G4_PERF_2X_DPR',
    devicePixelRatio: dpr,
    webgl2: glInfo,
    benchmarks: results,
  };
}
