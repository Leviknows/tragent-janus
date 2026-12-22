import { priceToY as mapPrice, type OverlayPlugin, type ViewportState } from '@tradecanvas/chart';
import type { PriceLineOverlay, PriceLineRole } from '@tragent-janus/protocol';

const colors: Record<PriceLineRole, string> = {
  entry: '#3b82f6', stop_loss: '#ef4444', take_profit: '#22c55e',
  liquidation: '#f97316', reference: '#a855f7', custom: '#94a3b8',
};
const dashes = { solid: [], dashed: [6, 4], dotted: [2, 3] };

export function priceToY(price: number, viewport: ViewportState): number {
  // The engine mapper reads only the legacy flag in 3.17.
  const v = viewport.scaleMode === 'logarithmic' && !viewport.logScale
    ? { ...viewport, logScale: true } : viewport;
  return mapPrice(price, v);
}

export interface PriceLinesPlugin extends OverlayPlugin {
  setLines(lines: readonly PriceLineOverlay[]): void;
}

export function createPriceLinesOverlay(initial: readonly PriceLineOverlay[] = []): PriceLinesPlugin {
  let lines = initial;
  return {
    descriptor: { id: 'janus-price-lines', name: 'Janus price lines', layer: 'overlay' },
    setLines(next) { lines = next; },
    render(ctx, { viewport }) {
      const { x, y: top, width, height } = viewport.chartRect;
      if (!lines.length || width < 24 || height < 20) return;
      ctx.save();
      ctx.beginPath();
      ctx.rect(x, top, width, height);
      ctx.clip();
      ctx.font = '600 11px system-ui, sans-serif';
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'right';
      ctx.lineWidth = 1;
      for (const line of lines) {
        const y = priceToY(line.price, viewport);
        if (!Number.isFinite(y) || y < top || y > top + height) continue;
        const color = line.color ?? colors[line.role];
        ctx.strokeStyle = color;
        ctx.setLineDash(dashes[line.lineStyle ?? 'solid']);
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(x + width, y);
        ctx.stroke();

        const label = line.label.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ').trim();
        const price = viewport.formatPrice?.(line.price) ?? String(line.price);
        const text = label ? `${label}  ${price}` : price;
        const w = Math.min(ctx.measureText(text).width + 14, width - 4);
        const right = x + width - 2;
        const center = Math.max(top + 10, Math.min(y, top + height - 10));
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.roundRect(right - w, center - 10, w, 20, 5);
        ctx.fill();
        ctx.fillStyle = '#0b1018';
        ctx.fillText(text, right - 7, center, w - 14);
      }
      ctx.restore();
    },
  };
}
