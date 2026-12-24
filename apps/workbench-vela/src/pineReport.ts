import type { PineRun } from './pineRuntime';

export type Inputs = Record<string, number | string | boolean>;
export type RunEvidence = { version: string; inputs: Inputs; props: Inputs; run: PineRun };
export type Comparison = {
  label: string; inputs: Inputs; props: Inputs; version: string; time: number;
  strategy: NonNullable<PineRun['strategy']>;
};
export type ReportOptions = {
  plots: string[]; trades: boolean; comparisons: readonly Comparison[];
};
export const maxReport = 120_000;

export function comparison(label: string, { run, version, inputs, props }: RunEvidence): Comparison {
  if (!run.strategy || !run.complete) throw new Error('请先运行完整的模拟策略');
  return { label, time: run.time, version, inputs, props, strategy: run.strategy };
}

// Use the add-on's own history. A newer computation must never be labelled
// with the version or inputs from a previous one, even on the same open bar.
export async function collectReport(
  { run, version, inputs, props }: RunEvidence, options: ReportOptions, fresh: () => boolean,
): Promise<string> {
  const check = () => {
    if (!fresh()) throw new Error('运行结果已变化，请重新准备附件');
  };
  const validate = (value: unknown) => {
    const text = JSON.stringify(value);
    if (text.length > maxReport) throw new Error('明细超过 120,000 字符，请减少序列或单独附加交易记录');
    return text;
  };
  check();
  if (!run.complete || options.comparisons.some(item => item.version !== version || item.time !== run.time)) {
    throw new Error('只能分享同一行情版本的完整计算结果');
  }
  if (!options.plots.length && !options.trades && !options.comparisons.length) {
    throw new Error('请先选择要分享的明细');
  }
  const series: Record<string, [number, number | null][]> = Object.create(null);
  const report = {
    version, time: run.time, forming: run.forming, inputs, props,
    series, trades: options.trades ? await run.trades() : undefined,
    comparisons: options.comparisons.length ? options.comparisons : undefined,
  };
  check();
  for (const key of new Set(options.plots)) {
    if (!Object.hasOwn(run.plots, key)) throw new Error('指标序列已变化');
    const points = await run.series(key);
    check();
    series[key] = points.map(({ time, value }) => [time, value]);
    validate(series);
  }
  return validate(report);
}
