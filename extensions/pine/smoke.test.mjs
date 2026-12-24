import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveObjectURL } from 'node:buffer';
import { Worker } from 'node:worker_threads';
import { PineWorkerEngine } from './dist/worker-engine.mjs';

// Run the add-on's actual browser worker in node:worker_threads. Only the message
// transport changes: the compiler, the Pine runtime and the emitted models are real.
class WorkerShim {
  constructor(url) {
    const blob = resolveObjectURL(url);
    const prelude = `
      import { parentPort } from 'node:worker_threads';
      globalThis.self = globalThis;
      self.postMessage = data => parentPort.postMessage(data);
      self.addEventListener = (type, listener) => parentPort.on(type, data => listener({data}));
      parentPort.on('message', data => self.onmessage?.({data}));
    `;
    this.worker = blob.text().then(source =>
      new Worker(new URL('data:text/javascript;base64,' + Buffer.from(prelude + source).toString('base64'))));
  }
  postMessage(data) { this.worker.then(worker => worker.postMessage(data)); }
  addEventListener(type, fn) { this.worker.then(worker => worker.on(type, data => fn({data}))); }
  terminate() { this.worker.then(worker => worker.terminate()); }
}

const bars = Array.from({ length: 40 }, (_, i) => ({
  time: Date.UTC(2025, 0, 1, i), open: 10 + i, high: 12 + i, low: 9 + i, close: 11 + i, volume: 100,
}));

test('Pine v6 worker computes SMA and rejects invalid source', {timeout: 15000}, async t => {
  globalThis.Worker = WorkerShim;
  const engine = new PineWorkerEngine();
  t.after(() => engine.terminate());
  async function execute(source, id) {
    const prepared = await engine.prepare(source, id);
    const { promise, resolve, reject } = Promise.withResolvers();
    const session = engine.execute({ prepared, bars, market: {symbol:'BTCUSDT', timeframe:'60'}, mode: 'static' }, {
      onModel: resolve, onError: reject,
    });
    try {
      await promise;
      return await session.getContext(['plots', 'strategy', 'trades']);
    } finally {
      session.stop();
    }
  }
  const context = await execute('//@version=6\nindicator("Worker", overlay=true)\nplot(ta.sma(close, 3), title="SMA")', 'sma');
  assert.equal(context.plots.SMA.at(-1).value, 49);
  const backtest = await execute('//@version=6\nstrategy("Example")\nif bar_index == 5\n    strategy.entry("A", strategy.long)\nif bar_index == 20\n    strategy.close("A")', 'strategy');
  assert.equal(backtest.strategy.wins, 1);
  assert.equal(backtest.trades.length, 1);
  await assert.rejects(execute('//@version=6\nindicator("Syntax")\nplot(', 'bad'));
});

test('two concurrent studies accept distinct parameter values and return full series', { timeout: 15000 }, async t => {
  globalThis.Worker = WorkerShim;
  const engine = new PineWorkerEngine();
  t.after(() => engine.terminate());
  async function movingAverage(id, length) {
    const prepared = await engine.prepare('//@version=6\nindicator("Study")\nperiod = input.int(3, "Length")\nplot(ta.sma(close, period), title="SMA")', id);
    const { promise, resolve, reject } = Promise.withResolvers();
    const session = engine.execute({
      prepared, bars, market: {symbol: 'BTCUSDT', timeframe: '60'}, mode: 'static',
      inputs: { [prepared.inputs[0].key]: length },
    }, { onModel: resolve, onError: reject });
    try {
      await promise;
      const context = await session.getContext(['plots']);
      return context.plots.SMA;
    } finally {
      session.stop();
    }
  }
  const [short, long] = await Promise.all([movingAverage('a', 3), movingAverage('b', 7)]);
  assert.equal(short.length, bars.length);
  assert.equal(long.length, bars.length);
  assert.equal(short.at(-1).value, 49);
  assert.equal(long.at(-1).value, 47);
});
