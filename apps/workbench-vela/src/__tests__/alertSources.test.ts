import { it, describe, expect, vi } from 'vitest';
import type { DrawingIR } from '@tragent-janus/protocol';
import { projectLine, createAlertSources } from '../alertSources';
import { alertSchema, crossed } from '../localTools';

const market = { venue: 'binance', marketType: 'spot', symbol: 'BTCUSDT' } as const;
const quote = { market, marketId: 'BINANCE:BTCUSDT', last: 102, timeMs: 1000 };
const line: DrawingIR = {
  id: 'line', kind: 'trend_line', anchors: [{ price: 100, timeMs: 1000 }, { price: 101, timeMs: 2000 }],
  style: { color: 'red', lineWidth: 1, lineStyle: 'solid' }, visible: true, locked: false,
  meta: { author: 'owner', private: false, untrustedText: false, createdAtMs: 1, updatedAtMs: 1 },
};

describe('line alerts', () => {
  it('uses the projected price of each sample even after rearming', () => {
    const projected = projectLine(line, 1000);
    expect(projected?.target).toBe(100);
    const rule = alertSchema.parse({ ...projected, market, status: 'active', created: 1900, direction: 'down' });
    expect(crossed(rule, { ...quote, timeMs: 2000 }, { ...quote, timeMs: 4000 }, 4000)).toBe(true);
    expect(crossed({ ...rule, direction: 'up' }, { ...quote, timeMs: 2000 }, { ...quote, timeMs: 4000 }, 4000)).toBe(false);
  });
  it('rejects vertical projections, invalid price extensions and indicator panes', () => {
    expect(projectLine({ ...line, anchors: [line.anchors[0]!, line.anchors[0]!] }, 2000)).toBeUndefined();
    expect(projectLine({ ...line, paneId: 'rsi' }, 1000)).toBeUndefined();
    expect(projectLine({ ...line, anchors: [{ timeMs: 0, price: 100 }, { timeMs: 1, price: 99 }] }, 200)).toBeUndefined();
    expect(projectLine({ ...line, kind: 'horizontal_ray' }, 3000)?.target).toBe(100);
  });
  it('coalesces midpoint polls and drops late responses after a replay or disconnect', async () => {
    const rpc = vi.fn(async () => ({ market, receivedAtMs: 4000, eventMs: null, bids: [['100','1']], asks: [['102','1']] }));
    const publish = vi.fn();
    const feed = createAlertSources({ rpc }, publish);
    const job = feed.request('mid', quote);
    void feed.request('mid', quote);
    feed.reset();
    await job;
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(publish).not.toHaveBeenCalled();
    await feed.request('mid', quote);
    expect(publish).toHaveBeenCalledWith('mid', undefined, { ...quote, last: 101, timeMs: 4000 });
  });
});
