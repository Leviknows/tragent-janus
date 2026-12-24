import { z } from 'zod';
import { VELA_THEME_PRESETS } from '@tragent-janus/adapter-vela';

// Whitelist cosmetic fields. Never restore the active comparison scale, chart
// type, zoom, custom plot data, drawings, marks or renderer extensions.
export const color = z.string().max(64).regex(/^(?:#[\da-f]{3,8}|rgba?\([\d., /%]+\))$/i);
const gridLine = z.object({ visible: z.boolean(), color });
export const appearanceSchema = z.object({
  name: z.string().trim().min(1).max(36),
  theme: z.enum(VELA_THEME_PRESETS),
  config: z.object({
    layout: z.object({ background: color, textColor: color, fontSize: z.number().min(6).max(32) }),
    candles: z.object({
      upColor: color, downColor: color, bodyVisible: z.boolean(), borderVisible: z.boolean(), wickVisible: z.boolean(),
      borderUpColor: color, borderDownColor: color, wickUpColor: color, wickDownColor: color,
    }),
    grid: z.object({ vertLines: gridLine, horzLines: gridLine }),
    priceScale: z.object({
      borderColor: color, labelsVisible: z.boolean(), currentPriceLine: z.boolean(), priceLabel: z.boolean(),
      countdown: z.boolean(), indicatorValueLabels: z.boolean(), indicatorNameLabels: z.boolean(),
    }),
  }),
});
export type Appearance = z.infer<typeof appearanceSchema>;

// A small, synthetic thumbnail that never reads market bars or the user's canvas.
export function previewAppearance({ config, name }: Appearance) {
  const sample = document.createElement('canvas');
  sample.width = 480;
  sample.height = 108;
  sample.className = 'jt-sample';
  sample.setAttribute('aria-label', name + ' · K 线配色示例');
  const ctx = sample.getContext('2d');
  if (!ctx) return sample;
  const { candles, grid, layout } = config;
  ctx.fillStyle = layout.background;
  ctx.fillRect(0, 0, 480, 108);
  if (grid.vertLines.visible) {
    ctx.fillStyle = grid.vertLines.color;
    for (let x = 48; x < 480; x += 48) ctx.fillRect(x, 0, 2, 108);
  }
  if (grid.horzLines.visible) {
    ctx.fillStyle = grid.horzLines.color;
    for (let y = 27; y < 108; y += 27) ctx.fillRect(0, y, 480, 2);
  }
  let from = 78;
  for (const [i, to] of [69, 50, 73, 53, 46, 59, 38, 27, 43, 54, 32, 46, 64, 57, 67, 42, 29, 47, 33, 21].entries()) {
    const up = to < from;
    const x = i * 24 + 6;
    const y = Math.min(from, to);
    const height = Math.abs(to - from);
    if (candles.wickVisible) {
      ctx.fillStyle = up ? candles.wickUpColor : candles.wickDownColor;
      ctx.fillRect(x + 5, y - 10, 2, height + 20);
    }
    ctx.fillStyle = candles.bodyVisible ? (up ? candles.upColor : candles.downColor) : layout.background;
    if (candles.bodyVisible || candles.borderVisible) ctx.fillRect(x, y, 12, height);
    if (candles.borderVisible) {
      ctx.lineWidth = 2;
      ctx.strokeStyle = up ? candles.borderUpColor : candles.borderDownColor;
      ctx.strokeRect(x, y, 12, height);
    }
    from = to;
  }
  return sample;
}
