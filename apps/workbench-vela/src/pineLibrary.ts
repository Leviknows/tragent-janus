import { z } from 'zod';
import { maxSource } from './pineRuntime';

export const libraryKey = 'janus:vela:pine:v1';
export const librarySchema = z.array(z.object({
  name: z.string().trim().min(1).max(64), source: z.string().min(1).max(maxSource), saved: z.number().int().nonnegative(),
  favorite: z.boolean().default(false),
})).max(40);
export type Library = z.infer<typeof librarySchema>;

export function filterLibrary(files: Library, search: string, category: string) {
  const query = search.toLowerCase().trim();
  return files.filter(file => {
    const strategy = /^\s*strategy\s*\(/m.test(file.source);
    return (category !== 'star' || file.favorite)
      && (category !== 'strategy' || strategy) && (category !== 'indicator' || !strategy)
      && (!query || (file.name + '\n' + file.source).toLowerCase().includes(query));
  });
}

export type ScriptBuffer = { name: string; source: string; baseline: string };

export function propose(current: ScriptBuffer, name: string, source: string) {
  if (current.source === source || !source.trim() || source.length > maxSource) return;
  return {
    before: { ...current },
    after: { name, source, baseline: current.baseline },
  };
}
