/** Follow menu order, wrapping at either end. A search field starts outside the list. */
export function menuFocusIndex(key: string, index: number, count: number): number | undefined {
  if (!count) return;
  switch (key) {
    case 'Home': return 0;
    case 'End': return count - 1;
    case 'ArrowDown': return (index + 1) % count;
    case 'ArrowUp': return index <= 0 ? count - 1 : index - 1;
  }
}

export function moveMenuFocus(event: KeyboardEvent, items: HTMLButtonElement[]) {
  if (event.isComposing || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
  const index = items.indexOf(event.target as HTMLButtonElement);
  const next = menuFocusIndex(event.key, index, items.length);
  if (next === undefined) return;
  event.preventDefault();
  event.stopPropagation();
  items[next]?.focus();
}
