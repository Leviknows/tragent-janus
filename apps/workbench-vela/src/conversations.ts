import { z } from 'zod';
import type { ChartReply, ChartQuestion } from '@tragent-janus/protocol';

const Turn = z.object({
  id: z.uuid(), role: z.string().max(40), prompt: z.string().max(4000), answer: z.string().max(12000),
  version: z.string().max(64), activity: z.array(z.string().max(200)).max(16),
});
export type ConversationTurn = z.infer<typeof Turn>;
const Session = z.object({ id: z.uuid(), target: z.string().max(384), turns: z.array(Turn).max(30) });
type Session = z.infer<typeof Session>;
const key = 'janus:vela:conversations:v1';
export function conversations(notify: (s: string) => void) {
  let list: Session[] = [];
  let saved = false;
  try {
    const raw = localStorage.getItem(key);
    if (raw) { list = Session.array().max(15).parse(JSON.parse(raw)); saved = true; }
  } catch { notify('本地会话记录不可用'); }
  let selected: Session | undefined;
  function store() {
    if (!saved) return;
    try { localStorage.setItem(key, JSON.stringify(list)); }
    catch { notify('本地空间不足，未保存新回复'); }
  }
  function choose(target: string, id?: string) {
    selected = list.find(s => s.target === target && (!id || s.id === id));
    if (id === 'new') selected = undefined;
    return selected?.turns ?? [];
  }
  function append(q: ChartQuestion, reply: ChartReply, role: string, activity: string[]) {
    if (!q.target) throw Error('没有图格标识');
    if (!selected || selected.target !== q.target) selected = { id: crypto.randomUUID(), target: q.target, turns: [] };
    const item = Turn.parse({ id: q.questionId, prompt: q.prompt, answer: reply.message, role, activity: activity.slice(-16).map(line => line.slice(0, 200)), version: q.snapshotVersion });
    selected.turns.push(item);
    selected.turns = selected.turns.slice(-30);
    list = [selected, ...list.filter(s => s !== selected)].slice(0, 15);
    store();
    return item;
  }
  return {
    append, choose,
    locate(target: string, id: string) {
      return list.find(s => s.target === target && s.turns.some(t => t.id === id))?.id;
    },
    options(target: string) { return list.filter(s => s.target === target).map(s => [s.id, s.turns[0]?.prompt.slice(0,22) ?? '问答'] as const); },
    get selected() { return selected?.id; },
    get saved() { return saved; },
    save(value: boolean) {
      if (!value) {
        try { localStorage.removeItem(key); } catch { return notify('无法删除已存会话，请检查浏览器设置'); }
      }
      saved = value;
      store();
    },
    history(q: ChartQuestion) {
      if (q.asOfMs !== null || selected?.target !== q.target) return [];
      return selected?.turns.slice(-6).map(({ prompt, answer }) => ({ prompt, answer })) ?? [];
    },
    clear() { list = list.filter(s => s !== selected); selected = undefined; store(); },
  };
}
