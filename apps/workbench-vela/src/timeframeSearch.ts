import { createInput } from '@luxalgo/vela-ui/input';
import { normalizeVelaTimeframe } from '@tragent-janus/adapter-vela';
import { TIMEFRAME_MS, type Timeframe } from '@tragent-janus/protocol';

export function matchesTimeframe(tf: Timeframe, query: string) {
  const term = query.trim().replace(/\s/g, '');
  if (!term) return true;
  const value = parseInt(tf);
  const minutes = tf === '1M' ? '' : String(TIMEFRAME_MS[tf] / 60_000);
  const unit = { m: '分钟', h: '小时', d: '日', w: '周', M: '月' }[tf.slice(-1)]!;
  const abbreviation = term.replace(/[HDW]/g, s => s.toLowerCase());
  const label = value + unit;
  return tf.startsWith(abbreviation) || tf.endsWith(abbreviation) && !/^\d/.test(term)
    || minutes === term || label.startsWith(term) || unit.includes(term) || tf === '1d' && ['天', '1天'].includes(term);
}

// Decorate the SDK list, retaining its own disabled states, favorites and
// selection handlers. Vela replaces its rows whenever a star is toggled.
export function installTimeframeSearch(root: HTMLElement) {
  const trigger = root.querySelector<HTMLElement>('#vela-topbar-tf');
  if (!trigger) return () => {};
  const { input, el } = createInput({ type: 'search', size: 'sm', fill: true, placeholder: '搜索周期' });
  input.setAttribute('aria-label', '搜索周期');
  input.title = '方向键选择，Enter 切换，Shift + Enter 收藏';
  const empty = document.createElement('span');
  empty.className = 'janus-period-empty';
  empty.textContent = '无匹配周期';
  let list: HTMLElement | null;
  let index = 0;
  let matches: HTMLElement[] = [];
  function filter() {
    if (!list) return;
    matches = [];
    for (const row of list.querySelectorAll<HTMLElement>('[data-vei-id]')) {
      const tf = normalizeVelaTimeframe(row.dataset.veiId!);
      row.hidden = !!tf && !matchesTimeframe(tf, input.value);
      row.removeAttribute('data-search-selected');
      if (!row.hidden && row.getAttribute('aria-disabled') !== 'true') matches.push(row);
    }
    for (const sep of list.querySelectorAll<HTMLElement>('[role=separator]')) sep.hidden = !!input.value;
    if (index >= matches.length) index = 0;
    empty.hidden = !!matches.length;
    if (input.value || document.activeElement === input) matches[index]?.setAttribute('data-search-selected', '');
  }
  input.oninput = () => { index = 0; filter(); if (list) list.scrollTop = 0; };
  input.onkeydown = event => {
    if (event.isComposing || event.key === 'Tab' || event.key === 'Escape') return;
    event.stopPropagation();
    if (!matches.length || !['ArrowDown', 'ArrowUp', 'Enter'].includes(event.key)) return;
    event.preventDefault();
    if (event.key === 'Enter') {
      const row = matches[index]!;
      if (event.shiftKey) {
        row.querySelector<HTMLElement>('[data-slot~="dropdown-menu-star"]')?.click();
        requestAnimationFrame(() => { if (el.isConnected) input.focus({ preventScroll: true }); });
      } else row.click();
      return;
    }
    index = (index + (event.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length;
    filter();
    matches[index]?.scrollIntoView({ block: 'nearest' });
  };
  const rows = new MutationObserver(() => {
    if (!list || list.contains(el)) return;
    list.prepend(el);
    list.append(empty);
    filter();
  });
  const state = new MutationObserver(() => {
    rows.disconnect();
    if (trigger.getAttribute('aria-expanded') !== 'true') return;
    list = document.getElementById(trigger.getAttribute('aria-controls') ?? '') ??
      document.querySelector<HTMLElement>('[role="menu"][aria-labelledby="vela-topbar-tf"]');
    if (!list) return;
    list.classList.add('janus-periods');
    list.prepend(el);
    list.append(empty);
    index = 0;
    input.value = '';
    filter();
    list.scrollTop = 0;
    rows.observe(list, { childList: true });
    requestAnimationFrame(() => {
      if (trigger.getAttribute('aria-expanded') === 'true') input.focus({ preventScroll: true });
    });
  });
  state.observe(trigger, { attributes: true, attributeFilter: ['aria-expanded'] });
  return () => { state.disconnect(); rows.disconnect(); el.remove(); empty.remove(); };
}
