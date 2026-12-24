import {
  ChartQuestionSchema, ChartReplySchema, JanusServiceError, formatMarketId,
  type Bar, type ChartQuestion, type ChartReply, type DrawingIR, type ViewportSnapshot,
} from '@tragent-janus/protocol';

export type Frame = Pick<ViewportSnapshot, 'market' | 'timeframe' | 'snapshotVersion' | 'visibleFromMs' | 'visibleToMs'>
  & Pick<ChartQuestion, 'target' | 'selectedBars' | 'insights'>
  & { asOfMs: number | null; recentBars: readonly Bar[]; drawings: DrawingIR[] };
export function reviewFrame(view: ViewportSnapshot, bars: readonly Bar[]): Frame {
  const { market, timeframe, snapshotVersion, visibleFromMs, visibleToMs, drawings, replay } = view;
  return {
    market, timeframe, snapshotVersion, visibleFromMs, visibleToMs, asOfMs: replay.asOfMs,
    recentBars: bars.slice(-60), drawings: drawings.filter(d => d.visible && !d.meta.private),
  };
}

function context(frame: Frame) {
  return [formatMarketId(frame.market), frame.timeframe, frame.asOfMs, frame.target].join('/');
}

function fingerprint(frame: Frame, id?: string) {
  return JSON.stringify(id ? frame.drawings.find(d => d.id === id) : frame.drawings);
}

// The agent may add findings before replying. New drawings were never part of
// the attachment and must not invalidate it. Revocation of an original still does.
function stillShared(captured: Frame, current: Frame) {
  const items = new Map(current.drawings.map(item => [item.id, item]));
  return captured.drawings.every(item => JSON.stringify(items.get(item.id)) === JSON.stringify(item));
}

// Freeze the data for the turn, but recheck access against the current chart. New ticks
// and viewport movement do not invalidate the owner's original question.
export class ChartReview {
  private readonly refs = new Map<string, string | undefined>();
  private picture?: { data: string; frame: Frame };
  private key?: string;
  private pending?: ChartQuestion;
  private generation = 0;
  private capturing = false;

  constructor(private readonly current: (includeSelection?: boolean) => Frame) {}

  get referenceIds() { return [...this.refs.keys()]; }
  get referenceId() { return this.referenceIds[0]; }
  get frozenVersion() { return this.picture?.frame.snapshotVersion; }
  get screenshot() { return this.picture?.data; }
  get busy() { return this.capturing; }
  get published() { return this.pending; }

  reset() {
    this.generation++;
    this.capturing = false;
    this.refs.clear();
    this.pending = this.picture = this.key = undefined;
  }

  refresh() {
    if (this.key === undefined) return true;
    let frame: Frame;
    // Access checks must still run while the owner is choosing the second endpoint.
    try { frame = this.current(false); } catch { this.reset(); return false; }
    if (context(frame) !== this.key || Date.now() >= (this.pending?.expiresAt ?? Infinity) ||
        this.referenceIds.some(id => fingerprint(frame, id) !== this.refs.get(id)) ||
        (this.picture && !stillShared(this.picture.frame, frame))) {
      this.reset();
      return false;
    }
    return true;
  }

  reference(id?: string) {
    if (this.pending || this.capturing) throw new Error('请先撤回问题或等待截图完成');
    if (!this.refresh()) throw new Error('请重新附加截图或引用');
    const frame = this.current(false);
    if (id && this.picture && !this.picture.frame.drawings.some(d => d.id === id)) {
      throw new Error('请先移除截图，再引用新增的画线');
    }
    if (id && !frame.drawings.some(d => d.id === id)) throw new Error('请选择主图中可见的公开画线');
    this.key = context(frame);
    if (!id) this.refs.clear();
    else if (this.refs.has(id)) this.refs.delete(id);
    else {
      if (this.refs.size >= 12) throw new Error('每次最多引用 12 项');
      this.refs.set(id, fingerprint(frame, id));
    }
  }

  async attach(capture: () => Promise<string>) {
    if (this.pending || this.capturing || !this.refresh()) throw new Error('请检查当前问题及引用');
    if (this.picture) { this.picture = undefined; return; }
    const frame = structuredClone(this.current());
    const generation = ++this.generation;
    this.key = context(frame);
    this.capturing = true;
    try {
      const data = await capture();
      if (generation !== this.generation) return;
      const now = this.current();
      if (context(frame) !== context(now) || fingerprint(frame) !== fingerprint(now) ||
          frame.snapshotVersion !== now.snapshotVersion) throw new Error('截图时图表已变化，请重试');
      if (!data.startsWith('data:image/png;base64,') || data.length > 4_000_000) throw new Error('截图不可用或过大');
      this.picture = { data, frame };
    } finally {
      if (generation === this.generation) this.capturing = false;
    }
  }

  publish(prompt: string, pine?: ChartQuestion['pine'], insights?: ChartQuestion['insights']) {
    if (this.pending || this.capturing || !this.refresh()) throw new Error('请检查当前问题及引用');
    const frame = this.picture?.frame ?? this.current();
    const { drawings, ...frozen } = frame;
    const reference = drawings.find(d => d.id === this.referenceId);
    const references = drawings.filter(d => this.refs.has(d.id));
    if (references.length !== this.refs.size) throw new Error('画线未包含在截图中，请重新附加');
    const parsed = ChartQuestionSchema.safeParse({
      ...frozen, questionId: crypto.randomUUID(), prompt, reference, screenshot: this.screenshot, pine,
      references: references.length > 1 ? references : undefined, expiresAt: Date.now() + 900_000,
      insights: { ...frozen.insights, ...insights },
    });
    if (!parsed.success) throw new Error('请检查问题、脚本长度和图表时间');
    this.key = context(frame);
    this.pending = structuredClone(parsed.data);
    return this.pending;
  }

  read() {
    return { question: this.pending && this.refresh() ? this.pending : null };
  }

  answer(raw: unknown): { question: ChartQuestion; reply: ChartReply } {
    const reply = ChartReplySchema.parse(raw);
    const { question } = this.read();
    if (!question || question.questionId !== reply.questionId) {
      throw new JanusServiceError('NOT_FOUND', 'This chart question expired or was already answered', 404);
    }
    this.reset();
    return { question, reply };
  }
}

export function checkedAttachment(attached: NonNullable<ChartQuestion['pine']>, current: ChartQuestion['pine'],
  version: string | undefined, target: string | undefined) {
  if (attached.source !== current?.source || attached.diagnostics !== current.diagnostics ||
      attached.report !== current.report) return;
  return version && version === target && current.result === attached.result ? attached : { source: attached.source, diagnostics: attached.diagnostics };
}
