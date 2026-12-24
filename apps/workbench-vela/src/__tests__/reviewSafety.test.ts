import { afterEach, describe, expect, it, vi } from 'vitest';
import type { VelaAdapter } from '@tragent-janus/adapter-vela';
import { ChartQuestionSchema, type ChartQuestion, type DrawingIR } from '@tragent-janus/protocol';
import { ChartReview } from '../chartReview';
import { conversations } from '../conversations';
import { createCommandHandler } from '../commands';
import { beginMarketChange, pickBars, profileAt, targetOf } from '../reviewContext';
import { parseAssistantResponse, proposalDrawing } from '../reviewLayers';

const market = { venue: 'binance', marketType: 'spot', symbol: 'BTCUSDT' } as const;
const bars = Array.from({length: 68}, (_, i) => ({ openMs: i * 10, closeMs: i * 10 + 10,
  open: 100, close: 102, low: 98, high: 103 + i, volume: 5, closed: true }));
const question: ChartQuestion = {
  market, timeframe: '1h', target: 'single/a/BINANCE:BTCUSDT/1h/live',
  questionId: crypto.randomUUID(), snapshotVersion: 'd'.repeat(64), asOfMs: null,
  visibleFromMs: 0, visibleToMs: 100, recentBars: bars.slice(-60), prompt: 'ask',
};
const line: DrawingIR = {
  kind: 'horizontal_line', id: 'level', visible: true, locked: false,
  anchors: [{ timeMs: 10, price: 100 }], style: { color: 'blue', lineWidth: 1, lineStyle: 'solid' },
  meta: { author: 'owner', private: false, untrustedText: false, createdAtMs: 1, updatedAtMs: 1 },
};
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('chart question evidence and authorization', () => {
  it('freezes multiple references and cancels if the second becomes private or time runs out', () => {
    vi.useFakeTimers();
    const other = structuredClone(line);
    other.id = 'second';
    const review = new ChartReview(() => ({ ...question, drawings: [line,other].filter(d => !d.meta.private) }));
    review.reference(line.id);
    review.reference(other.id);
    review.reference(line.id);
    expect(review.referenceIds).toEqual(['second']);
    review.reference(line.id);
    const q = review.publish('Both');
    expect(q.reference?.id).toBe('second');
    expect(q.references?.map(i => i.id)).toEqual(['level', 'second']);
    other.meta.private = true;
    expect(review.read().question).toBeNull();
    review.publish('Again');
    vi.advanceTimersByTime(900000);
    expect(review.read().question).toBeNull();
  });

  it('rejects mismatched native chart data and overlapping pending switches', () => {
    const chart = { market: { symbol: 'BINANCE:BTCUSDT', timeframe: '1h' }, data: { canonicalSymbol: (s: string) => s } };
    const adapter = {
      getWorkspace: () => ({ active: { id: 'a', chart } }),
      getChart: () => chart, getGridLayout: () => 'single', getCurrentSnapshot: () => ({ meta: question }),
      getReplayState: () => ({ asOfMs: null }),
    } as unknown as VelaAdapter;
    expect(targetOf(adapter).target).toEqual(question.target);
    const first = beginMarketChange(adapter, 1), second = beginMarketChange(adapter, 2);
    first();
    expect(() => targetOf(adapter)).toThrow();
    second();
    expect(targetOf(adapter).main).toBe(true);
    chart.market.symbol = 'BINANCE:ETHUSDT';
    expect(() => targetOf(adapter)).toThrow();
    chart.market.symbol = 'BINANCE:BTCUSDT';
    chart.market.timeframe = '5m';
    expect(() => targetOf(adapter)).toThrow();
  });

  it('uses inclusive reversed selection and applies the replay cutoff to TPO and all evidence', () => {
    expect(pickBars(bars, 31, 10)).toEqual(bars.slice(1,4));
    const tpo = profileAt([...bars, { ...bars[0]!, closed: false }], '1h', 40);
    expect(tpo?.bars).toEqual(bars.slice(0,4));
    const replay = { ...question, asOfMs: 40, recentBars: bars.slice(0,4), insights: {tpo} };
    expect(ChartQuestionSchema.safeParse(replay).success).toBe(true);
    for (const insights of [
      {tpo: profileAt(bars, '1h', null)},
      {frames: [{timeframe:'5m', snapshotVersion: question.snapshotVersion, bars}]},
      {native: {date:'2025-01-10', time:'14:00', groups:[]}},
    ]) expect(ChartQuestionSchema.safeParse({ ...replay,insights }).success).toBe(false);
    expect(ChartQuestionSchema.safeParse({ ...replay, selectedBars:bars }).success).toBe(false);
  });

  it('allows only bounded proposal data and never trusts provider metadata or hidden actions', () => {
    const simple = {kind:line.kind, anchors:line.anchors};
    const result = parseAssistantResponse(['Analysis','```janus',JSON.stringify([simple]),'```',
      '```janus-edits','[{"id":"level","action":"remove"}]','```','```pine','plot(close)','```'].join('\n'));
    expect(result).toMatchObject({ message:'Analysis', pineDraft:'plot(close)', proposals:[simple], edits:[{id:'level',action:'remove'}] });
    expect(proposalDrawing(question, simple).meta).toMatchObject({author:'agent',tag:'review:' + question.questionId});
    for (const raw of [{ ...simple, meta: line.meta }, { ...simple, kind:'rectangle' },
      { ...simple, anchors:[{timeMs:1e17,price:1}] }]) expect(() => proposalDrawing(question, raw)).toThrow();
    expect(() => proposalDrawing({...question,asOfMs:5},simple)).toThrow();
    expect(parseAssistantResponse('```janus\n[{"run":true}]\n```').proposals).toBeUndefined();
  });

  it('rejects direct changes to owner, private, protected or locked drawings before the renderer runs', async () => {
    const mutation = vi.fn();
    for (const original of [line, {...line, meta:{...line.meta, author:'agent', private:true}},
      {...line, locked:true, meta:{...line.meta, author:'mcp'}}, {...line, meta:{...line.meta, author:'agent',tag:'review:1'}}]) {
      const handle = createCommandHandler({getDrawings:()=>[original], updateDrawingAs:mutation, removeDrawingAs:mutation} as unknown as VelaAdapter, vi.fn());
      for (const command of ['update_drawing','remove_drawing'] as const) {
        await expect(handle({type:'command',commandId:'test',command,payload:{id:'level',patch:{text:'change'}}}))
          .rejects.toMatchObject({code:'PRIVACY_VIOLATION'});
      }
    }
    expect(mutation).not.toHaveBeenCalled();
  });

  it('keeps bounded text history per target, only persists on opt-in, and never carries it into replay', () => {
    const db = new Map<string,string>();
    vi.stubGlobal('localStorage',{getItem:(k:string)=>db.get(k),setItem:(k:string,v:string)=>db.set(k,v),removeItem:(k:string)=>db.delete(k)});
    const s = conversations(vi.fn());
    for (let i=0;i<33;i++) {
      const q = {...question, questionId:crypto.randomUUID(), prompt:'question-'+i, pine:{source:'secret source'}};
      s.append(q,{questionId:q.questionId,message:'answer',pineDraft:'unapproved draft'},'Local',Array(24).fill('read'));
    }
    expect(db.size).toBe(0);
    expect(s.history(question)).toHaveLength(6);
    expect(s.history({...question,asOfMs:10})).toEqual([]);
    expect(s.history({...question,target:'elsewhere'})).toEqual([]);
    s.save(true);
    expect([...db.values()].join('')).not.toMatch(/secret source|unapproved draft/);
    const restored = conversations(vi.fn());
    expect(restored.choose(question.target!)).toHaveLength(30);
    expect(restored.options('elsewhere')).toEqual([]);
    restored.save(false);
    expect(db.size).toBe(0);
  });
});
