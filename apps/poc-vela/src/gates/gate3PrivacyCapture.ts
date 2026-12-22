import type { SerializedDrawing, Vela } from '@luxalgo/vela';
import { VelaWorkspace } from '@luxalgo/vela/workspace';
import type { DrawingIR } from '@tragent-janus/protocol';
import { generateJanusBars, toVelaBars } from '../fixtures';
import { clearStage, createBox, waitFrames, waitMs } from '../utils';

export interface SavedImageInfo {
  bytes: number;
  magicHex: string;
  valid: boolean;
}

const yellow = '#ffea00';
const cyan = '#00e5ff';
const magenta = '#ff00ff';

function screenshot(chart: Vela) {
  const canvas = chart.renderer.screenshotCanvas();
  if (!canvas) throw new Error('Gate 3 requires renderer.screenshotCanvas()');
  return canvas;
}

function readPixels(canvas: HTMLCanvasElement): ImageData {
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Gate 3 requires a readable 2D screenshot');
  return ctx.getImageData(0, 0, canvas.width, canvas.height);
}

function isMagenta(r: number, g: number, b: number): boolean {
  return r > 200 && g < 60 && b > 200;
}

interface PriceBands {
  hlineY: number;
  boxTop: number;
  boxBottom: number;
  dpr: number;
}

// The two private drawings occupy disjoint price bands. Compare their masks pixel by pixel.
function measure(image: ImageData, baseline: ImageData, bands: PriceBands) {
  const { data, width, height } = image;
  if (width !== baseline.width || height !== baseline.height) throw new Error('Gate 3 raster size changed');
  const before = baseline.data;
  let magentaPixels = 0;
  let publicCyanPixels = 0;
  let changedMagentaPixels = 0;
  const hline = { pixels: 0, changed: 0 };
  const box = { pixels: 0, changed: 0 };
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i]!;
    const g = data[i + 1]!;
    const b = data[i + 2]!;
    if (r < 60 && g > 200 && b > 220) publicCyanPixels++;
    const privatePixel = isMagenta(r, g, b);
    const changed = data !== before && privatePixel !== isMagenta(before[i]!, before[i + 1]!, before[i + 2]!);
    if (!privatePixel && !changed) continue;
    if (privatePixel) magentaPixels++;
    if (changed) changedMagentaPixels++;
    const y = Math.floor(i / 4 / width) / bands.dpr;
    // Include half the stroke and one CSS pixel for antialiasing.
    const region = Math.abs(y - bands.hlineY) <= 4 ? hline
      : y >= bands.boxTop - 3 && y <= bands.boxBottom + 3 ? box : null;
    if (region && privatePixel) region.pixels++;
    if (region && changed) region.changed++;
  }
  return { magentaPixels, publicCyanPixels, changedMagentaPixels, hline, box };
}

function capturePublicOnly(chart: Vela, privateDocs: SerializedDrawing[], baseline: ImageData, bands: PriceBands) {
  const { drawings } = chart;
  const before = JSON.stringify(drawings.toJSON());
  const events = ['drawing:created', 'drawing:edited', 'drawing:removed', 'drawing:replaced', 'drawing:history'] as const;
  let eventsFiredDuringCapture = 0;
  const unsubscribe = events.map(event => chart.on(event, () => { eventsFiredDuringCapture++; }));
  try {
    // Never yield to a repaint, user input or an asynchronous save with the override installed.
    let publicCapture, pngUrl, webpUrl, storeUnchangedDuringCapture;
    try {
      drawings.setExternalDrag(privateDocs.map(d => ({ ...d, visible: false })));
      const pubCanvas = screenshot(chart);
      publicCapture = measure(readPixels(pubCanvas), baseline, bands);
      pngUrl = pubCanvas.toDataURL('image/png');
      webpUrl = pubCanvas.toDataURL('image/webp');
      storeUnchangedDuringCapture = JSON.stringify(drawings.toJSON()) === before;
    } finally {
      drawings.setExternalDrag(null);
    }
    const restored = measure(readPixels(screenshot(chart)), baseline, bands);
    const storeUnchanged = storeUnchangedDuringCapture && JSON.stringify(drawings.toJSON()) === before;
    return { publicCapture, restored, pngUrl, webpUrl, eventsFiredDuringCapture, storeUnchanged };
  } finally {
    for (const off of unsubscribe) off();
  }
}

export async function runGate3PrivacyCapture(
  stage: HTMLElement,
  onCapture?: (name: string) => Promise<void>,
  onSaveDataUrl?: (name: string, dataUrl: string) => Promise<SavedImageInfo>,
) {
  clearStage(stage);
  const container = createBox(stage, 1200, 640);
  const bars = generateJanusBars('BTCUSDT', 200, 3001, 62_000);
  let priceToY: ((price: number) => number) | undefined;
  const ws = new VelaWorkspace(container, {
    layout: false,
    symbol: 'BINANCE:BTCUSDT',
    timeframe: '1h',
    data: toVelaBars(bars),
    animations: false,
    maxDevicePixelRatio: 2,
    persist: false,
    locale: 'zh-CN',
    theme: 'dark',
    // Observe the price pane's CSS coordinates while keeping Vela's default ticks.
    priceAxis: {
      ticks(ctx) {
        if (ctx.pane.kind === 'price') priceToY = ctx.priceToY;
        return null;
      },
    },
  });

  try {
    const chart = ws.chart;
    await chart.ready();
    await waitFrames(4);
    await waitMs(150);

    const { drawings, renderer } = chart;
    const drawingsSupported = drawings.supported;
    const devicePixelRatio = window.devicePixelRatio;
    if (!drawingsSupported) return { drawingsSupported, devicePixelRatio, allAssertionsPassed: false };

    const visibleRange = chart.getVisibleRange();
    const visible = visibleRange
      ? bars.filter(b => b.openMs >= visibleRange.from && b.openMs <= visibleRange.to).slice(-80)
      : bars.slice(120, 186);
    if (visible.length < 4) throw new Error('Gate 3 requires visible bars for the drawing anchors');
    const minLow = Math.min(...visible.map(b => b.low));
    const maxHigh = Math.max(...visible.map(b => b.high));
    const price = (fraction: number) => minLow + (maxHigh - minLow) * fraction;
    const midPrice = price(0.5);
    const boxHigh = price(0.86);
    const boxLow = price(0.64);
    const last = visible.length - 1;
    const anchor = (index: number, value: number) => ({ time: visible[index]!.openMs, price: value });
    const start = Math.floor(last * 0.08);
    // This part of the seeded series trades in the upper band, so the box covers candles.
    const boxEnd = Math.ceil(last * 0.32);
    const boxIntersectedBars = visible.slice(start, boxEnd + 1).filter(b => b.low <= boxHigh && b.high >= boxLow).length;
    const hlineIntersectedBars = visible.filter(b => b.low <= midPrice && b.high >= midPrice).length;
    const trend = drawings.add('trendline', {
      anchors: [anchor(start, price(0.16)), anchor(Math.min(start + 40, last), price(0.4))],
      style: { lineColor: yellow, lineWidth: 4 },
    });
    const hline = drawings.add('hline', {
      anchors: [anchor(Math.floor(last / 2), midPrice)],
      style: { lineColor: magenta, lineWidth: 6 },
    });
    const box = drawings.add('box', {
      anchors: [anchor(start, boxHigh), anchor(boxEnd, boxLow)],
      style: { lineColor: magenta, lineWidth: 4, fillColor: magenta, fillOpacity: 1 },
    });
    if (!trend || !hline || !box) throw new Error('Gate 3 could not create all three drawings');
    const publicId = trend.id;
    drawings.bringToFront(box.id);
    const sidecar = new Map<string, DrawingIR['meta']>();
    for (const drawing of [trend, hline, box]) {
      const isPrivate = drawing.id !== publicId;
      sidecar.set(drawing.id, {
        author: isPrivate ? 'owner' : 'agent',
        private: isPrivate,
        untrustedText: drawing.id === publicId,
        createdAtMs: drawing.createdAt,
        updatedAtMs: drawing.createdAt,
      });
    }
    await waitFrames(2);
    drawings.update(publicId, { style: { ...trend.style, lineColor: cyan, lineWidth: 5 } });
    sidecar.get(publicId)!.updatedAtMs = Date.now();
    await waitFrames(2);

    const publicColor = () => drawings.all().find(d => d.id === publicId)?.style.lineColor ?? null;
    const canUndoBeforeCapture = drawings.canUndo();
    const canRedoBeforeCapture = drawings.canRedo();
    const publicColorBeforeCapture = publicColor();
    const baseCanvas = screenshot(chart);
    const { width, height } = baseCanvas;
    const plot = [...ws.active.host.querySelectorAll('canvas')].find(c => c.width === width && c.height === height);
    if (!plot || !priceToY) throw new Error('Gate 3 could not measure the native plot');
    const { width: containerCssWidth, height: containerCssHeight } = container.getBoundingClientRect();
    const { width: plotCssWidth, height: plotCssHeight } = plot.getBoundingClientRect();
    if (!plotCssWidth || !plotCssHeight) throw new Error('Gate 3 plot has no CSS size');
    const effectiveDpr = width / plotCssWidth;
    const baseImage = readPixels(baseCanvas);
    const bands = {
      hlineY: priceToY(midPrice),
      boxTop: priceToY(boxHigh),
      boxBottom: priceToY(boxLow),
      dpr: height / plotCssHeight,
    };
    const baseline = measure(baseImage, baseImage, bands);
    const baseUrl = baseCanvas.toDataURL('image/png');
    const baselinePng = await onSaveDataUrl?.('gate3-capture-with-private.png', baseUrl) ?? null;
    await onCapture?.('gate3-workspace-with-private.png');

    const privateIds = new Set([...sidecar].filter(([, meta]) => meta.private).map(([id]) => id));
    const privateDocs = drawings.all().filter(d => privateIds.has(d.id));
    const hlineZ = privateDocs.find(d => d.id === hline.id)?.zIndex ?? null;
    const boxZ = privateDocs.find(d => d.id === box.id)?.zIndex ?? null;
    const candleOrder = renderer.get('candleZOrder');
    const candleZ = typeof candleOrder === 'number' ? candleOrder : null;
    const { publicCapture, restored, pngUrl, webpUrl, eventsFiredDuringCapture, storeUnchanged } =
      capturePublicOnly(chart, privateDocs, baseImage, bands);

    const canUndoAfterCapture = drawings.canUndo();
    const canRedoAfterCapture = drawings.canRedo();
    drawings.undo();
    const publicColorAfterUndo = publicColor();
    const canRedoAfterUndo = drawings.canRedo();
    drawings.redo();
    const publicColorAfterRedo = publicColor();

    const canUndoBeforeFromJson = drawings.canUndo();
    drawings.fromJSON(drawings.toJSON());
    const canUndoAfterFromJson = drawings.canUndo();

    const pngHeaderValid = pngUrl.startsWith('data:image/png;');
    const webpHeaderValid = webpUrl.startsWith('data:image/webp;');
    const bothPrivateVisible = privateDocs.length === 2 && baseline.hline.pixels > 0 && baseline.box.pixels > 0;
    const privateHidden = bothPrivateVisible && publicCapture.magentaPixels === 0;
    // Never hand a failed isolation probe to a caller as a public image.
    const publicPng = privateHidden && pngHeaderValid && onSaveDataUrl
      ? await onSaveDataUrl('gate3-capture-public-only.png', pngUrl) : null;
    const publicWebp = privateHidden && webpHeaderValid && onSaveDataUrl
      ? await onSaveDataUrl('gate3-capture-public-only.webp', webpUrl) : null;

    const assertions = {
      drawingsSupported,
      fixedSize: containerCssWidth === 1200 && containerCssHeight === 640,
      dpr2x: devicePixelRatio === 2 && effectiveDpr === 2 && height === 2 * plotCssHeight,
      priceInRange: minLow < midPrice && midPrice < maxHigh,
      candleOverlap: hlineIntersectedBars > 0 && boxIntersectedBars > 0,
      drawingDepth: renderer.capabilities.drawingDepth === true && candleZ !== null
        && hlineZ !== null && hlineZ < candleZ && boxZ !== null && boxZ > candleZ,
      bothPrivateVisible,
      privateHidden,
      publicPreserved: baseline.publicCyanPixels > 0 && publicCapture.publicCyanPixels === baseline.publicCyanPixels
        && restored.publicCyanPixels === baseline.publicCyanPixels,
      privateRestored: restored.changedMagentaPixels === 0 && restored.magentaPixels === baseline.magentaPixels,
      noMutations: eventsFiredDuringCapture === 0 && storeUnchanged,
      historyPreserved: canUndoBeforeCapture && !canRedoBeforeCapture && canUndoAfterCapture && !canRedoAfterCapture
        && publicColorBeforeCapture === cyan && publicColorAfterUndo === yellow && canRedoAfterUndo && publicColorAfterRedo === cyan,
      fromJsonClearsUndo: canUndoBeforeFromJson && !canUndoAfterFromJson,
      pngValid: baseUrl.startsWith('data:image/png;') && pngHeaderValid && (!onSaveDataUrl || !!(baselinePng?.valid && publicPng?.valid)),
      webpValid: webpHeaderValid && (!onSaveDataUrl || publicWebp?.valid === true),
    };
    return {
      allAssertionsPassed: Object.values(assertions).every(Boolean),
      assertions,
      drawingsSupported, devicePixelRatio, containerCssWidth, containerCssHeight,
      plotCssWidth, plotCssHeight, width, height, effectiveDpr,
      visibleRange, anchorBarCount: visible.length, minLow, midPrice, maxHigh,
      hlineZ, candleZ, boxZ, hlineIntersectedBars, boxIntersectedBars,
      sidecar: Object.fromEntries(sidecar),
      baselineMagentaPixels: baseline.magentaPixels,
      baselinePublicCyanPixels: baseline.publicCyanPixels,
      publicCaptureMagentaPixels: publicCapture.magentaPixels,
      publicCapturePublicCyanPixels: publicCapture.publicCyanPixels,
      postRestoreMagentaPixels: restored.magentaPixels,
      postRestorePublicCyanPixels: restored.publicCyanPixels,
      regions: {
        hline: { baseline: baseline.hline, public: publicCapture.hline, restored: restored.hline },
        box: { baseline: baseline.box, public: publicCapture.box, restored: restored.box },
      },
      changedMagentaPixels: { public: publicCapture.changedMagentaPixels, restored: restored.changedMagentaPixels },
      pngHeaderValid, webpHeaderValid, baselinePng, publicPng, publicWebp,
      eventsFiredDuringCapture, storeUnchanged,
      canUndoBeforeCapture, canRedoBeforeCapture, publicColorBeforeCapture,
      canUndoAfterCapture, canRedoAfterCapture, publicColorAfterUndo, canRedoAfterUndo, publicColorAfterRedo,
      canUndoBeforeFromJson, canUndoAfterFromJson,
    };
  } finally {
    ws.destroy();
  }
}
