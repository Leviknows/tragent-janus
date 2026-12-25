import {
  VELA_LAYOUTS, velaLayoutAreas, velaLayoutLabel, type VelaAdapter,
} from '@tragent-janus/adapter-vela';
import { moveMenuFocus } from './menuNavigation';

// Vela owns the grid, selection, positioning and four native sync switches.
// Its preset buttons are recreated when opening or refreshing the picker.
export function enhanceLayoutPicker(adapter: VelaAdapter, notify: (message: string) => void) {
  const { root } = adapter.getWorkspace();
  const trigger = root.querySelector<HTMLButtonElement>('#vela-topbar-layout');
  const choices = root.querySelector<HTMLElement>('.vela-lp-presets');
  const sync = root.querySelector<HTMLElement>('.vela-lp-sync');
  const panel = choices?.closest<HTMLElement>('.vela-lp');
  if (!trigger || !choices || !sync || !panel) return () => {};
  trigger.dataset.actionId = 'janus.layout';
  trigger.setAttribute('aria-haspopup', 'dialog');
  panel.role = 'dialog';
  panel.setAttribute('aria-label', '多图布局与联动');

  const decorate = () => {
    for (const button of choices.querySelectorAll('button')) {
      const layout = VELA_LAYOUTS.find(id => velaLayoutLabel(id) === button.textContent);
      const areas = layout && velaLayoutAreas(layout);
      if (!layout || !areas) continue;
      button.title = velaLayoutLabel(layout);
      button.setAttribute('aria-label', button.title);
      button.setAttribute('aria-pressed', String(layout === adapter.getGridLayout()));
      const glyph = document.createElement('span');
      glyph.className = 'janus-layout-glyph';
      glyph.ariaHidden = 'true';
      glyph.style.gridTemplateAreas = areas.map(row => '"' + row + '"').join(' ');
      for (const name of new Set(areas.join(' ').split(' '))) {
        const cell = document.createElement('span');
        cell.style.gridArea = name;
        glyph.append(cell);
      }
      button.replaceChildren(glyph);
    }
  };

  const extra = document.createElement('div');
  extra.className = 'janus-sync';
  const refresh = (['time', 'drawings'] as const).map(key => {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'vela-lp-sync-row';
    row.role = 'switch';
    const label = document.createElement('span');
    label.className = 'vela-lp-label';
    label.textContent = key === 'time' ? '时间与日期范围' : '公开画线';
    const pill = document.createElement('span');
    pill.className = 'vela-lp-switch';
    pill.ariaHidden = 'true';
    row.append(label, pill);
    extra.append(row);
    const reflect = () => {
      const on = adapter.getGridSync()[key];
      row.setAttribute('aria-checked', String(on));
      pill.classList.toggle('on', on);
    };
    row.onclick = () => {
      const on = !adapter.getGridSync()[key];
      adapter.setGridSync({ [key]: on });
      if (key === 'drawings' && on) notify('仅将主图的公开绘图同步到同品种副图');
      reflect();
    };
    return reflect;
  });
  sync.after(extra);
  const events = new AbortController();
  const { signal } = events;
  const items = () => [...panel.querySelectorAll<HTMLButtonElement>('button:enabled')];
  // Vela replaces the switch rows on every toggle. Keep keyboard focus on
  // the replacement, without returning to the first grid square on refresh.
  let focused: HTMLButtonElement | undefined;
  let focusedIndex = -1;
  panel.addEventListener('focusin', event => {
    if (!(event.target instanceof HTMLButtonElement)) return;
    focused = event.target;
    focusedIndex = items().indexOf(focused);
  }, { signal });
  const observer = new MutationObserver(records => {
    if (trigger.ariaExpanded !== 'true') return;
    decorate();
    refresh.forEach(update => update());
    if (records.some(record => record.target === trigger)) {
      items()[0]?.focus();
    } else if (focused && !focused.isConnected && document.activeElement === document.body) {
      items()[focusedIndex]?.focus();
    }
  });
  observer.observe(trigger, { attributes: true, attributeFilter: ['aria-expanded'] });
  observer.observe(choices, { childList: true });
  observer.observe(sync, { childList: true });

  panel.addEventListener('keydown', event => {
    if (event.isComposing) return;
    // The SDK handles Escape on document capture. Return focus after it closes.
    if (event.key === 'Escape') {
      event.stopPropagation();
      trigger.focus({ preventScroll: true });
    } else if (event.key === 'Enter' || event.key === ' ') {
      // Keep the button's own click, but don't fire workspace shortcuts.
      event.stopPropagation();
    } else {
      moveMenuFocus(event, items());
    }
  }, { signal });
  panel.addEventListener('click', event => {
    if (!event.detail && trigger.ariaExpanded === 'false') trigger.focus({ preventScroll: true });
  }, { signal });

  // SDK 0.11 handles pointerdown only. Let keyboard activation select a square too.
  for (const square of panel.querySelectorAll<HTMLButtonElement>('.vela-lp-sq')) {
    square.addEventListener('click', event => {
      if (event.detail || trigger.ariaExpanded !== 'true') return;
      const name = (Number(square.dataset.r) + 1) + 'x' + (Number(square.dataset.c) + 1);
      const layout = VELA_LAYOUTS.find(id => id === name);
      if (layout) {
        trigger.click();
        adapter.setGridLayout(layout);
      }
    }, { signal });
  }
  return () => {
    events.abort();
    observer.disconnect();
    extra.remove();
  };
}
