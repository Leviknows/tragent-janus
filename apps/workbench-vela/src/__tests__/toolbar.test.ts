import { defaultToolbar } from '@tragent-janus/adapter-vela';
import { describe, expect, it, vi } from 'vitest';
import { drawingSections } from '../drawingFlyout';
import { menuFocusIndex, moveMenuFocus } from '../menuNavigation';

describe('toolbar keyboard navigation', () => {
  it('moves in display order, wraps and jumps to both ends', () => {
    expect(menuFocusIndex('ArrowDown', 0, 28)).toBe(1);
    expect(menuFocusIndex('ArrowUp', 1, 28)).toBe(0);
    expect(menuFocusIndex('ArrowDown', 27, 28)).toBe(0);
    expect(menuFocusIndex('ArrowUp', 0, 28)).toBe(27);
    expect(menuFocusIndex('Home', 13, 28)).toBe(0);
    expect(menuFocusIndex('End', 13, 28)).toBe(27);
  });

  it('enters the filtered tool list from search and leaves empty lists and activation alone', () => {
    expect(menuFocusIndex('ArrowDown', -1, 3)).toBe(0);
    expect(menuFocusIndex('ArrowUp', -1, 3)).toBe(2);
    expect(menuFocusIndex('ArrowUp', -1, 0)).toBeUndefined();
    expect(menuFocusIndex('Enter', 0, 2)).toBeUndefined();
    expect(menuFocusIndex(' ', 0, 2)).toBeUndefined();
  });

  it('handles navigation before chart shortcuts and does not intercept IME or modified keys', () => {
    const items = [{ focus: vi.fn() }, { focus: vi.fn() }] as unknown as HTMLButtonElement[];
    const event = { key: 'End', target: items[0], preventDefault: vi.fn(), stopPropagation: vi.fn() };
    for (const flags of [{ isComposing: true }, { ctrlKey: true }, { defaultPrevented: true }]) {
      moveMenuFocus({ ...event, ...flags } as unknown as KeyboardEvent, items);
    }
    expect(event.preventDefault).not.toHaveBeenCalled();
    moveMenuFocus(event as unknown as KeyboardEvent, items);
    expect(items[1]!.focus).toHaveBeenCalledOnce();
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(event.stopPropagation).toHaveBeenCalledOnce();
  });
});

describe('drawing tool flyout', () => {
  const groups = defaultToolbar().groups;
  const group = groups.find(g => g.sections && g.sections.length > 1)!;
  it('preserves native section order and limits blank searches to the opened group', () => {
    expect(drawingSections(groups, group.id, '  ')).toEqual(group.sections);
    expect(drawingSections(groups, 'absent', '')).toEqual([]);
  });

  it('searches across groups by label or type and restores sections after clearing', () => {
    const tool = groups.find(g => g !== group && g.tools.length)!.tools[0]!;
    for (const query of [tool.label, ' ' + tool.type.toUpperCase() + ' ']) {
      expect(drawingSections(groups, group.id, query).flatMap(s => s.tools)).toContain(tool);
    }
    expect(drawingSections(groups, group.id, 'does-not-exist')).toEqual([]);
    expect(drawingSections(groups, group.id, '')).toEqual(group.sections);
  });
});
