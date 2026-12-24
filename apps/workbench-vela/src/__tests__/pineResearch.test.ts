import { describe, expect, it, vi } from 'vitest';
import { filterLibrary, librarySchema, propose } from '../pineLibrary';
import { collectReport, comparison, type RunEvidence } from '../pineReport';
import { example, strategyExample, type PineRun } from '../pineRuntime';

describe('Pine library and AI code review', () => {
  it('keeps previous libraries and filters starred versions by title or source', () => {
    const files = librarySchema.parse([
      { name: 'EMA', source: example, saved: 1 },
      { name: 'Test', source: strategyExample, saved: 2, favorite: true },
    ]);
    expect(files[0]?.favorite).toBe(false);
    expect(filterLibrary(files, 'ema ', 'indicator')).toEqual([files[0]]);
    expect(filterLibrary(files, 'teSt', 'star')).toEqual([files[1]]);
    expect(filterLibrary(files, 'sma(', 'strategy')).toEqual([files[1]]);
    expect(filterLibrary(files, 'ema', 'strategy')).toEqual([]);
  });

  it('keeps the local draft and baseline separate from the proposal for accept and rollback', () => {
    const buffer = { name: 'My script', source: example, baseline: 'draft' };
    const proposal = propose(buffer, 'Proposed', strategyExample)!;
    expect(buffer.source).toBe(example);
    expect(proposal.before).toEqual(buffer);
    expect(proposal.after.source).toBe(strategyExample);
    expect(proposal.after.baseline).toBe('draft');
    expect(propose(buffer, 'Proposed', example)).toBeUndefined();
    expect(propose(buffer, 'Proposed', 'x'.repeat(32001))).toBeUndefined();
  });
});

function evidence(): RunEvidence {
  return {
    version: 'a'.repeat(64), inputs: { period: 20 }, props: { initialCapital: 1000 },
    run: {
      time: 123, forming: false, complete: true, plots: { SMA: 22, Other: 0 },
      strategy: { netPnl: 21 },
      series: vi.fn(async () => [{ time: 1, value: null }, { time: 2, value: 22 }]),
      trades: vi.fn(async () => [{ id: 'test', open: false, pnl: 21 }]),
    } as unknown as PineRun,
  };
}

describe('Pine historical reports', () => {
  it('reads only explicitly chosen plots, preserves gaps and omits trades by default', async () => {
    const data = evidence();
    const report = await collectReport(data, { plots: ['SMA'], trades: false, comparisons: [] }, () => true);
    expect(JSON.parse(report)).toMatchObject({ series: { SMA: [[1, null], [2, 22]] }, inputs: { period: 20 } });
    expect(data.run.series).toHaveBeenCalledOnce();
    expect(data.run.trades).not.toHaveBeenCalled();
    expect(report).not.toContain('Other');
  });

  it('includes selected simulated trades and comparable results only', async () => {
    const data = evidence(), item = comparison('A', data);
    const options = { plots: [], trades: true, comparisons: [item] };
    const report = await collectReport(data, options, () => true);
    expect(JSON.parse(report)).toMatchObject({ trades: [{ id: 'test' }], comparisons: [item] });
    expect(data.run.series).not.toHaveBeenCalled();
    item.version = 'b'.repeat(64);
    await expect(collectReport(data, options, () => true)).rejects.toThrow('同一行情');
  });

  it('rejects stale results, unknown fields and oversized data rather than silently truncating', async () => {
    const data = evidence();
    const options = { plots: ['Bad'], trades: false, comparisons: [] };
    await expect(collectReport(data, options, () => true)).rejects.toThrow('序列已变化');
    options.plots = ['SMA'];
    const fresh = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(true).mockReturnValue(false);
    await expect(collectReport(data, options, fresh)).rejects.toThrow('运行结果已变化');
    vi.mocked(data.run.series).mockResolvedValue(Array.from({ length: 13000 }, () => ({ time: 1000, value: 500 })));
    await expect(collectReport(data, options, () => true)).rejects.toThrow('120,000');
  });
});
