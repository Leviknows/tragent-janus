import { registerLayout } from '@luxalgo/vela/workspace';

const rectangles = {
  '1x1': '1', '1x2': '2h', '1x3': 'g1x3', '1x4': 'g1x4',
  '2x1': '2v', '2x2': '4', '2x3': 'g2x3', '2x4': '8',
  '3x1': 'g3x1', '3x2': 'g3x2', '3x3': 'g3x3', '3x4': 'g3x4',
  '4x1': 'g4x1', '4x2': 'g4x2', '4x3': 'g4x3', '4x4': 'g4x4',
};
const asymmetric = {
  'left-2': ['左大 · 右二', ['a b', 'a c']],
  'left-3': ['左大 · 右三', ['a b', 'a c', 'a d']],
  'right-2': ['左二 · 右大', ['b a', 'c a']],
  'top-2': ['上大 · 下二', ['a a', 'b c']],
  'top-3': ['上大 · 下三', ['a a a', 'b c d']],
  'bottom-2': ['上二 · 下大', ['b c', 'a a']],
} as const;

export type VelaGridLayout = keyof typeof rectangles | keyof typeof asymmetric;
export const VELA_LAYOUTS = [...Object.keys(rectangles), ...Object.keys(asymmetric)] as VelaGridLayout[];

export function velaLayoutAreas(layout: VelaGridLayout): readonly string[] | undefined {
  return Object.hasOwn(asymmetric, layout) ? asymmetric[layout as keyof typeof asymmetric][1] : undefined;
}

export function velaLayoutLabel(layout: VelaGridLayout): string {
  return Object.hasOwn(asymmetric, layout) ? asymmetric[layout as keyof typeof asymmetric][0] : layout;
}

export function toVelaLayout(layout: string): string {
  if (Object.hasOwn(asymmetric, layout)) return 'janus-' + layout;
  return Object.hasOwn(rectangles, layout) ? rectangles[layout as keyof typeof rectangles] : '1';
}

export function fromVelaLayout(id: string): VelaGridLayout {
  return VELA_LAYOUTS.find(layout => toVelaLayout(layout) === id) ?? '1x1';
}

export function gridCellCount(layout: VelaGridLayout): number {
  if (Object.hasOwn(asymmetric, layout)) {
    return new Set(asymmetric[layout as keyof typeof asymmetric][1].join(' ').split(' ')).size;
  }
  return layout.split('x').reduce((n, x) => n * Number(x), 1);
}

// The shared registry owns geometry. Only a known name is saved or imported.
export function registerJanusLayouts(): void {
  for (const [name, [label, areas]] of Object.entries(asymmetric)) {
    const regions = [...new Set(areas.join(' ').split(' '))].sort();
    registerLayout({
      id: toVelaLayout(name), label, areas: [...areas],
      cols: areas[0].split(' ').map(() => 1), rows: areas.map(() => 1),
      cells: regions.map((area, index) => ({ id: 'c' + (index + 1), area })),
    });
  }
}
