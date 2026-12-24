import { expect, it } from 'vitest';
import type { VelaAdapter } from '@tragent-janus/adapter-vela';
import type { BridgeClient } from '../bridgeClient';
import { ChartReview } from '../chartReview';
import { localFixture } from '../localFixture';
import { reviewContext } from '../reviewContext';
import { proposalDrawing } from '../reviewLayers';

it('preserves AI provenance when quoting a secondary layer and revokes it on privacy or replay changes', async () => {
  const market = { venue: 'binance', marketType: 'spot', symbol: 'BTCUSDT' } as const;
  const snapshot = await localFixture(market, '1h', 100);
  const chart = {
    data: { canonicalSymbol: (symbol: string) => symbol },
    market: { symbol: 'BINANCE:BTCUSDT', timeframe: '1h' },
    indicators: () => [], renderer: { dataWindowReadout: () => null }, getVisibleRange: () => null,
  };
  let drawings: ReturnType<typeof proposalDrawing>[] = [];
  let ownerPrivate = false;
  let asOfMs: number | null = null;
  const adapter = {
    getChart: () => ({}), getWorkspace: () => ({ active: { id: 'c2', chart } }),
    getGridLayout: () => '1x2', getCurrentSnapshot: () => snapshot,
    getReplayState: () => ({ asOfMs }), getDefaultOwnerPrivate: () => ownerPrivate,
    getSecondaryDrawings: () => drawings,
  } as unknown as VelaAdapter;
  const bridge = { isConnected: () => true, rpc: async () => snapshot } as unknown as BridgeClient;
  const ctx = reviewContext(adapter, bridge);
  await ctx.prepare();
  const review = new ChartReview(ctx.frame);
  const question = review.publish('Show a level');
  review.reset();
  const layer = proposalDrawing(question, {
    kind: 'horizontal_line', anchors: [{ timeMs: snapshot.bars[0]!.openMs, price: 50 }], text: 'Reply',
  });
  drawings = [layer, { ...layer, id: 'hidden', visible: false }];
  expect(ctx.publicDrawings()).toEqual([layer]);
  review.reference(layer.id);
  const next = review.publish('Review this');
  expect(next.reference?.meta).toMatchObject({
    author: 'agent', tag: 'review:' + question.questionId, untrustedText: true,
  });
  ownerPrivate = true;
  expect(review.read().question).toBeNull();
  expect(ctx.publicDrawings()).toEqual([]);
  ownerPrivate = false;
  asOfMs = snapshot.bars.at(-1)!.closeMs;
  expect(ctx.publicDrawings()).toEqual([]);
});
