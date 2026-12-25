import { nativeStudySettings, type Vela, type VelaAdapter } from '@tragent-janus/adapter-vela';
import type { StudyTemplate } from './localTools';

export function captureStudies(adapter: VelaAdapter, name: string, getIndicators: () => StudyTemplate['indicators'], focused: boolean) {
  const primary = adapter.getChart();
  const chart = focused ? adapter.getWorkspace().chart : primary;
  return {
    name, indicators: chart === primary ? getIndicators() : [],
    natives: nativeStudySettings(chart).filter(item => item.type !== 'compare'),
  };
}

/** Keep Pine, comparisons, price lines and the canonical series independent. */
export function replaceStudies(chart: Vela, template: StudyTemplate, allowed: Set<string>, primary: boolean) {
  const natives = template.natives.filter(item => allowed.has(item.type));
  const skipped = natives.length < template.natives.length || (!primary && !!template.indicators.length);
  if (skipped && !natives.length && !(primary && template.indicators.length)) {
    throw Error('当前图格不支持此模板中的指标，已保留原指标');
  }
  const previous = chart.indicators().filter(handle => handle.nativeType && handle.nativeType !== 'compare'
    && !handle.nativeType.startsWith('janus.'));
  const added: ReturnType<Vela['addNativeIndicator']>[] = [];
  try {
    for (const { type, inputs, visible } of natives) {
      const handle = chart.addNativeIndicator(type, { inputs });
      added.push(handle);
      if (visible === false) handle.setVisible(false);
    }
  } catch (error) {
    for (const handle of added) handle.remove();
    throw error;
  }
  for (const handle of previous) handle.remove();
  return skipped;
}
