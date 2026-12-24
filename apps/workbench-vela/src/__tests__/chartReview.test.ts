import { describe, it, expect } from 'vitest';
import type { DrawingIR, ViewportSnapshot } from '@tragent-janus/protocol';
import { ChartReview, checkedAttachment, reviewFrame } from '../chartReview';

function setup() {
  const drawing: DrawingIR = {
    id: 'owner', kind: 'horizontal_line', anchors: [{ timeMs: 10, price: 100 }], visible: true, locked: false,
    style: { color: 'red', lineWidth: 1, lineStyle: 'solid' },
    meta: { author: 'owner', private: false, untrustedText: false, createdAtMs: 1, updatedAtMs: 1 },
  };
  const view: ViewportSnapshot = {
    market: { venue: 'binance', symbol: 'BTCUSDT', marketType: 'spot' }, timeframe: '1h',
    visibleFromMs: 0, visibleToMs: 100, priceMin: 0, priceMax: 101, snapshotVersion: 'a'.repeat(64),
    drawings: [drawing], replay: { snapshotVersion: null, active: false, asOfMs: null, speed: 1, playing: false }, indicators: [],
  };
  const review = new ChartReview(() => reviewFrame(view, []));
  return { review, drawing, view };
}
const png = 'data:image/png;base64,AQID';

describe('owner controls the chart review lifecycle', () => {
  it('only shares on publish, freezes the original version and consumes one matching reply', async () => {
    const { review, view } = setup();
    review.reference('owner');
    await review.attach(async () => png);
    expect(review.read().question).toBeNull();
    view.snapshotVersion = 'b'.repeat(64);
    const q = review.publish('Explain');
    expect(q.snapshotVersion).toBe('a'.repeat(64));
    expect(q.reference?.id).toBe('owner');
    expect(q.screenshot).toBe(png);
    expect(q.pine).toBeUndefined();
    view.visibleFromMs = 40;
    expect(review.read().question?.visibleFromMs).toBe(0);
    const reply = { questionId: q.questionId, message: '<img>', pineDraft: 'plot(close)' };
    expect(() => review.answer({ ...reply, questionId: crypto.randomUUID() })).toThrow();
    expect(review.answer(reply)).toEqual({ question: q, reply });
    expect(() => review.answer(reply)).toThrow();
    expect(review.read().question).toBeNull();
  });
  it('rejects private, hidden or removed references at selection and after publication', () => {
    for (const action of ['private', 'hide', 'delete', 'edit']) {
      const { review, view, drawing } = setup();
      review.reference('owner');
      review.publish('Check this');
      if (action === 'private') drawing.meta.private = true;
      if (action === 'hide') drawing.visible = false;
      if (action === 'delete') view.drawings = [];
      if (action === 'edit') drawing.anchors[0]!.price++;
      expect(review.read().question).toBeNull();
      if (action !== 'edit') expect(() => review.reference('owner')).toThrow();
    }
  });
  it('withdraws a screenshot when an unrelated drawing becomes private', async () => {
    const { review, drawing } = setup();
    await review.attach(async () => png);
    review.publish('Check chart');
    drawing.meta.private = true;
    expect(review.read().question).toBeNull();
    expect(review.screenshot).toBeUndefined();
  });
  it('allows AI annotations before an answer without granting them retroactive inclusion', async () => {
    const { review, view, drawing } = setup();
    review.reference('owner');
    await review.attach(async () => png);
    const { questionId } = review.publish('Mark resistance');
    view.drawings.push({ ...drawing, id: 'finding', meta: { ...drawing.meta, author: 'agent' } });
    expect(review.read().question?.reference?.id).toBe('owner');
    expect(review.answer({ questionId, message: 'Found it' }).question.screenshot).toBe(png);
  });
  it('never associates an older Pine result with a newer screenshot or edited study', () => {
    const attached = { source: 'plot(close)', result: '100' };
    expect(checkedAttachment(attached, attached, 'a', 'a')).toEqual(attached);
    expect(checkedAttachment(attached, attached, 'a', 'b')).toEqual({ source: attached.source });
    expect(checkedAttachment(attached, { ...attached, result: '101' }, 'a', 'a')).toEqual({ source: attached.source });
    expect(checkedAttachment(attached, { source: 'plot(open)' }, 'a', 'a')).toBeUndefined();
    expect(checkedAttachment(attached, undefined, 'a', 'a')).toBeUndefined();
  });
  it('keeps only the last 60 bars and rejects future or forming bars in a replay question', () => {
    const { view } = setup();
    const bars = Array.from({ length: 65 }, (_, i) => ({
      openMs: i * 10, closeMs: i * 10 + 9, open: 100, close: 102, low: 98, high: 103, volume: 5, closed: true,
    }));
    view.replay.asOfMs = 649;
    const review = new ChartReview(() => reviewFrame(view, bars));
    const question = review.publish('Review');
    expect(question.recentBars).toEqual(bars.slice(5));
    review.reset();
    view.replay.asOfMs = 648;
    expect(() => review.publish('Future')).toThrow();
    view.replay.asOfMs = 649;
    bars.at(-1)!.closed = false;
    expect(() => review.publish('Forming')).toThrow();
    expect(review.read().question).toBeNull();
  });
  it('drops late captures and invalidates turns on market, timeframe, or replay changes', async () => {
    const { review, view } = setup();
    const job = review.attach(async () => png);
    review.reset();
    await job;
    expect(review.screenshot).toBeUndefined();
    for (const change of [
      () => { view.market.symbol = 'ETHUSDT'; }, () => { view.timeframe = '1m'; }, () => { view.replay.asOfMs = 30; },
    ]) {
      review.publish('Check', { source: 'plot(close)' });
      change();
      expect(review.read().question).toBeNull();
    }
  });
});
