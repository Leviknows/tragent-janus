import { createBadge } from '@luxalgo/vela-ui/badge';
import { createButton } from '@luxalgo/vela-ui/button';
import { createInput } from '@luxalgo/vela-ui/input';
import { createItemGroup } from '@luxalgo/vela-ui/item';
import { createPopover, type Popover } from '@luxalgo/vela-ui/popover';
import { defaultToolbar, disposeWithin, type VelaWorkspace } from '@tragent-janus/adapter-vela';
import { drawingIcon } from './drawingPicker';
import { moveMenuFocus } from './menuNavigation';

type Groups = ReturnType<typeof defaultToolbar>['groups'];
const shortcutIds = new Map([
  ['trendline', 'drawings.trendline'], ['hline', 'drawings.hline-cursor'], ['vline', 'drawings.vline-cursor'],
]);

export function drawingSections(groups: Groups, id: string, query: string): Array<Pick<Groups[number], 'label' | 'tools'>> {
  const term = query.trim().toLowerCase();
  return groups.filter(group => term || group.id === id)
    .flatMap(group => group.sections?.length ? group.sections : [group])
    .map(({ label, tools }) => ({
      label, tools: tools.filter(tool => !term || [tool.label, tool.type].some(text => text.toLowerCase().includes(term))),
    })).filter(section => section.tools.length);
}

// Vela 0.11 exposes no group flyout slot. Keep the primary tool, magnet,
// collapse and mobile actions with the SDK and replace only group chevrons.
export function installDrawingFlyout(ws: VelaWorkspace) {
  let current: Popover | undefined;
  const close = () => current?.hide();
  const off = [ws.on('cell:active', close), ws.on('layout:changed', close)];
  function open(event: MouseEvent) {
    if (!(event.target instanceof Element)) return;
    const arrow = event.target.closest<HTMLButtonElement>('.vela-dtb-arrow');
    const id = arrow?.closest<HTMLElement>('[data-group]')?.dataset.group;
    if (!arrow || !id) return;
    const { chart, active } = ws;
    const { symbol, timeframe } = active;
    const groups = defaultToolbar(chart.i18n).groups;
    if (!groups.some(group => group.id === id && group.tools.length)) return;
    event.preventDefault();
    event.stopPropagation();
    if (current?.trigger === arrow) return close();
    close();

    const search = createInput({ type: 'search', size: 'sm', fill: true, placeholder: '搜索画图工具' });
    search.input.setAttribute('aria-label', '搜索画图工具');
    const list = createItemGroup({ label: '画图工具', className: 'janus-tool-list' });
    const rail = arrow.closest('.vela-dtb')!;
    const gap = rail.getBoundingClientRect().right - arrow.getBoundingClientRect().right;
    const popover = createPopover({
      host: ws.root, trigger: arrow, position: 'absolute', side: 'right', align: 'start',
      collisionBoundary: ws.root.querySelector<HTMLElement>('.vela-ws-main') ?? ws.root,
      sideOffset: Math.max(0, gap), slot: 'janus-drawing-flyout',
      content: body => body.append(search.el, list.el),
      onClose() {
        current = undefined;
        arrow.setAttribute('aria-expanded', 'false');
        document.removeEventListener('keydown', escape, true);
        offMarket();
        popover.destroy();
      },
    });
    const offMarket = chart.on('market:changed', () => {
      if (active.symbol !== symbol || active.timeframe !== timeframe) close();
    });
    current = popover;
    const shortcuts = new Map(ws.keymap.bindings().map(binding => [binding.id, binding.display[0]]));
    const fresh = () => current === popover && ws.chart === chart && active.symbol === symbol && active.timeframe === timeframe;
    const choices: HTMLButtonElement[] = [];
    const render = () => {
      disposeWithin(list.el);
      const rows: HTMLElement[] = [];
      choices.length = 0;
      for (const section of drawingSections(groups, id, search.input.value)) {
        const head = document.createElement('div');
        head.className = 'janus-tool-heading';
        head.append(section.label, createBadge({ text: String(section.tools.length), variant: 'secondary', count: true }).el);
        rows.push(head);
        for (const tool of section.tools) {
          const row = document.createElement('div');
          row.className = 'janus-tool-row';
          const keys = shortcuts.get(shortcutIds.get(tool.type) ?? '');
          const pick = createButton({
            text: tool.label, icon: drawingIcon(tool), variant: 'ghost', size: 'sm',
            keysEnd: keys?.includes('+') ? keys.split('+') : Array.from(keys ?? ''),
            onClick() {
              if (!fresh() || !list.el.contains(row)) return;
              chart.drawings.setTool(tool.type);
              close();
              active.host?.focus({ preventScroll: true });
            },
          });
          pick.el.setAttribute('aria-pressed', String(chart.drawings.getTool() === tool.type));
          const label = (on: boolean) => (on ? '取消收藏 ' : '收藏 ') + tool.label;
          const starred = chart.drawings.isFavorite(tool.type);
          const star = createButton({
            label: label(starred), variant: 'favorite', size: 'icon-xs', pressed: starred,
            onPressedChange(on) {
              if (!fresh() || !list.el.contains(row)) return;
              chart.drawings.setFavorite(tool.type, on);
              star.setPressed(on);
              star.setText(label(on));
              search.input.focus({ preventScroll: true });
            },
          });
          row.append(pick.el, star.el);
          rows.push(row);
          choices.push(pick.el);
        }
      }
      list.setItems(rows);
      if (!choices.length) list.el.textContent = '没有匹配的画图工具';
      else if (search.input.value.trim()) choices[0]!.dataset.first = 'true';
      list.el.scrollTop = 0;
      popover.reposition();
    };
    // Clear a search before the kit's document-level Escape closes the popover.
    const escape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || !popover.el.contains(e.target as Node)) return;
      if (e.isComposing) {
        e.stopImmediatePropagation();
        return;
      }
      if (!search.input.value) {
        arrow.focus({ preventScroll: true });
        return;
      }
      e.preventDefault();
      e.stopImmediatePropagation();
      search.setValue('');
      render();
      search.input.focus();
    };
    popover.el.role = 'dialog';
    popover.el.setAttribute('aria-label', '画图工具');
    popover.el.onkeydown = e => {
      if (e.isComposing) return;
      const typing = e.target === search.input;
      if (typing && e.key === 'Enter') {
        e.preventDefault();
        choices[0]?.click();
      } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        if (typing || choices.includes(e.target as HTMLButtonElement)) moveMenuFocus(e, choices);
      }
      e.stopPropagation();
    };
    search.input.oninput = render;
    arrow.setAttribute('aria-expanded', 'true');
    document.addEventListener('keydown', escape, true);
    render();
    popover.show();
    search.input.focus({ preventScroll: true });
  }
  ws.root.addEventListener('click', open, true);
  return () => {
    close();
    off.forEach(fn => fn());
    ws.root.removeEventListener('click', open, true);
  };
}
