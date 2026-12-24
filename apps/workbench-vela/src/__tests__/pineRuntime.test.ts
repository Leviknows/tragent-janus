import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ScriptingEngine, Vela } from '@tragent-janus/adapter-vela';
import { createPineSession, guardedEngine, example, strategyExample, type PineRun, type PineStatus } from '../pineRuntime';
import { localFixture } from '../localFixture';

const instrument = { venue: 'binance', marketType: 'spot', symbol: 'BTCUSDT' } as const;

async function fixture() {
  const snapshot = await localFixture(instrument, '1h', 100);
  const listeners = new Map<string, (value: unknown) => void>();
  const emit = (name: string, value: unknown) => listeners.get(name)?.(value);
  const handles = new Map<string, { id: string; source: string; visible: boolean; inputValues(): object; propValues(): object; remove(): void }>();
  const chart = {
    on(event: string, fn: (event: unknown) => void) {
      listeners.set(event, fn);
      return () => listeners.delete(event);
    },
    addIndicator(source: string, { id }: { id: string }) {
      handles.set(id, { id, source, visible: true, inputValues: () => ({}), propValues: () => ({}), remove() {
        handles.delete(id);
        emit('indicator:removed', { id });
      } });
    },
    indicators: () => [...handles.values()],
    registerEngine: vi.fn(),
  };
  const adapter = {
    getCurrentSnapshot: () => snapshot,
    getChart: () => chart as unknown as Vela,
    getReplayState: () => ({ active: snapshot.meta.asOfMs != null, asOfMs: snapshot.meta.asOfMs, playing: false, speed: 1, snapshotVersion: snapshot.meta.snapshotVersion }),
    whenReady: async () => {},
  };
  const worker = { terminate: vi.fn() } as unknown as ScriptingEngine & { terminate(): void };
  const load = vi.fn(async () => worker);
  const states: PineStatus[] = [];
  const session = createPineSession(adapter, state => states.push(state), load);
  function complete() {
    const id = chart.indicators().at(-1)!.id;
    emit('script:run', {
      id, time: snapshot.bars.at(-1)!.openMs, complete: true, warnings: [],
      plots: { EMA: 88.1 }, title: 'Test', forming: false,
    } as unknown as PineRun);
    return id;
  }
  return { session, complete, handles, emit, states, listeners, snapshot, load, worker };
}

afterEach(() => { vi.useRealTimers(); });

describe('local Pine session', () => {
  it('removes the failed first study before releasing its worker, including on retries', async () => {
    const { session, handles, emit, worker } = await fixture();
    for (let attempt = 1; attempt <= 3; attempt++) {
      await session.execute(example);
      const id = [...handles.keys()].at(-1)!;
      emit('indicator:error', { id, error: new Error('line 8') });
      expect(handles.size).toBe(0);
      expect(session.studies()).toHaveLength(0);
      expect(worker.terminate).toHaveBeenCalledTimes(attempt);
      session.reset();
    }
  });

  it('uses a one-run diagnostic grant once and drops it on success, stop or replay', async () => {
    for (const mode of ['failed', 'complete', 'cancel', 'replay']) {
      const { session, complete, handles, emit, snapshot } = await fixture();
      const onCompileError = vi.fn();
      await session.execute(example, { onCompileError });
      const id = [...handles.keys()][0];
      if (mode === 'complete') complete();
      if (mode === 'cancel') session.reset();
      if (mode === 'replay') snapshot.meta.asOfMs = 100;
      emit('indicator:error', { id, error: new Error('line 8') });
      emit('indicator:error', { id, error: new Error('late') });
      expect(onCompileError).toHaveBeenCalledTimes(mode === 'failed' ? 1 : 0);
      if (mode === 'failed') expect(onCompileError).toHaveBeenCalledWith('line 8');
      session.reset();
    }
  });
  it('shares only explicitly attached, visible results matching the source and the current candle version', async () => {
    const { session, snapshot, complete, emit, load } = await fixture();
    expect(session.share(example)).toEqual({ source: example });
    expect(load).not.toHaveBeenCalled();
    await session.execute(example);
    const id = complete();
    expect(session.share(example)?.result).toContain('EMA 88.1');
    expect(session.share(example + ' ')).toEqual({ source: example + ' ' });
    snapshot.meta.snapshotVersion = 'b'.repeat(64);
    expect(session.share(example)).toEqual({ source: example });
    complete();
    expect(session.share(example)).toEqual({ source: example });
    emit('indicator:visibility', { id, visible: false });
    expect(session.share(example)).toEqual({ source: example });
    session.reset();
  });

  it('retains the previous script until a successful replacement, then detaches listeners on legend removal', async () => {
    const { session, handles, complete, emit, states, listeners, worker } = await fixture();
    await session.execute(example);
    const first = complete();
    await session.execute(strategyExample);
    emit('indicator:error', { id: [...handles.keys()].at(-1), error: new Error('line 7') });
    expect(states.at(-1)?.error).toBe('line 7');
    expect([...handles.keys()]).toEqual([first]);
    await session.execute(strategyExample);
    const next = complete();
    expect([...handles.keys()]).toEqual([next]);
    handles.get(next)!.remove();
    expect(worker.terminate).toHaveBeenCalledOnce();
    expect(listeners.size).toBe(0);
  });

  it('cancels delayed loads, discards replay results and blocks stale events', async () => {
    const { snapshot, session, handles, states, listeners, worker, complete, load } = await fixture();
    let release!: () => void;
    load.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(worker); }));
    const pending = session.execute(example);
    await Promise.resolve();
    session.reset();
    release();
    await pending;
    expect(worker.terminate).toHaveBeenCalledOnce();
    expect(handles.size).toBe(0);
    await session.execute(example);
    complete();
    snapshot.meta.asOfMs = snapshot.bars[30]!.closeMs;
    expect(session.share(example)).toEqual({ source: example });
    expect(handles.size).toBe(0);
    expect(listeners.size).toBe(0);
    await session.execute(example);
    expect(load).toHaveBeenCalledTimes(2);
    expect(states.at(-1)?.error).toContain('回放');
  });

  it('rejects non-Pine text, reports missing plug-ins, and stops an unresponsive worker', async () => {
    const { session, worker, handles, states, load } = await fixture();
    await session.execute('console.log("hello")');
    expect(load).not.toHaveBeenCalled();
    load.mockRejectedValueOnce(new Error('missing'));
    await session.execute(example);
    expect(states.at(-1)?.error).toBe('missing');
    vi.useFakeTimers();
    await session.execute(example);
    vi.advanceTimersByTime(20_000);
    expect(states.at(-1)?.error).toContain('超时');
    expect(handles.size).toBe(0);
    expect(worker.terminate).toHaveBeenCalledOnce();
  });
});

it('keeps secondary series requests on live charts and discards late data and models', async () => {
  let live = false;
  let same = true;
  let fetch!: NonNullable<Parameters<ScriptingEngine['execute']>[0]['fetchSeries']>;
  let message!: Parameters<ScriptingEngine['execute']>[1];
  const worker = {
    execute(...[input, handlers]: Parameters<ScriptingEngine['execute']>) {
      fetch = input.fetchSeries!;
      message = handlers;
      return {} as ReturnType<ScriptingEngine['execute']>;
    },
    terminate: vi.fn(),
  } as unknown as ScriptingEngine & { terminate(): void };
  const engine = guardedEngine(worker, () => same, () => live);
  const request = vi.fn(async () => []);
  const onModel = vi.fn();
  engine.execute({ fetchSeries: request } as unknown as Parameters<ScriptingEngine['execute']>[0], { onModel });
  await expect(fetch('ETHUSDT', '240', {})).rejects.toThrow('实时行情');
  expect(request).not.toHaveBeenCalled();
  live = true;
  const delayed = fetch('ETHUSDT', '240', {});
  expect(request).toHaveBeenCalledOnce();
  same = false;
  await expect(delayed).rejects.toThrow('图表已切换');
  message.onModel({} as Parameters<typeof message.onModel>[0]);
  expect(onModel).not.toHaveBeenCalled();
});

describe('Pine multi-study and evidence lifecycle', () => {
  it('overlays different studies and replaces only the selected one after success', async () => {
    const { session, complete, handles, load, worker, emit } = await fixture();
    await session.execute(example);
    const first = complete();
    await session.execute(strategyExample, { append: true });
    const second = complete();
    expect([...handles.keys()]).toEqual([first, second]);
    expect(session.selected()).toBe(second);
    expect(load).toHaveBeenCalledOnce();
    session.select(first);
    expect(session.selected()).toBe(first);
    await session.execute(strategyExample);
    emit('indicator:error', { id: [...handles.keys()].at(-1), error: new Error('Bad source') });
    expect([...handles.keys()]).toEqual([first, second]);
    await session.execute(example);
    const third = complete();
    expect([...handles.keys()]).toEqual([second, third]);
    session.remove(third);
    expect(session.selected()).toBe(second);
    expect(worker.terminate).not.toHaveBeenCalled();
    session.remove(second);
    expect(handles.size).toBe(0);
    expect(worker.terminate).toHaveBeenCalledOnce();
  });

  it('caps the number of simultaneous studies and retires the whole worker on replay', async () => {
    const { session, complete, handles, snapshot, states, worker } = await fixture();
    for (let i = 0; i < 8; i++) {
      await session.execute(example, { append: true });
      complete();
    }
    await session.execute(example, { append: true });
    expect(handles.size).toBe(8);
    expect(states.at(-1)?.error).toContain('8');
    snapshot.meta.asOfMs = snapshot.bars[38]!.closeMs;
    session.refresh();
    expect(handles.size).toBe(0);
    expect(session.studies()).toEqual([]);
    expect(worker.terminate).toHaveBeenCalledOnce();
  });

  it('does not expose diagnostics without consent or after edits and retries', async () => {
    const { session, emit, handles, complete } = await fixture();
    await session.execute(example);
    emit('indicator:error', { id: [...handles.keys()][0], error: new Error('E'.repeat(4500)) });
    expect(session.share(example)).toEqual({ source: example });
    expect(session.share(example, true)?.diagnostics).toHaveLength(4000);
    expect(session.share(strategyExample, true)?.diagnostics).toBeUndefined();
    await session.execute(example);
    complete();
    expect(session.share(example, true)?.diagnostics).toBeUndefined();
    session.reset();
  });

  it('does not attach stale series after changes to inputs, quotes or another study', async () => {
    const { session, emit, states, complete } = await fixture();
    await session.execute(example);
    const id = complete();
    const run = states.at(-1)!.run!;
    const attachment = { run, text: 'history' };
    expect(session.share(example, false, attachment)?.report).toBe('history');
    expect(session.share(strategyExample, false, attachment)?.report).toBeUndefined();
    emit('indicator:inputs', { id });
    expect(session.share(example, false, attachment)?.report).toBeUndefined();
    complete();
    expect(session.share(example, false, attachment)?.report).toBeUndefined();
    session.reset();
  });
});
