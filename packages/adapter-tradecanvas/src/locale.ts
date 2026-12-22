import { registerWidgetLocale } from '@tradecanvas/chart/widget';
import { zh } from '@tradecanvas/chart/widget/locales';

let registered = false;

export function ensureZhLocale(): void {
  if (registered) return;
  registerWidgetLocale('zh', zh);
  registered = true;
}
