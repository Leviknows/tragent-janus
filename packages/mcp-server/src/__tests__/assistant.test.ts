import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { EventEmitter, once } from 'node:events';
import { Readable, Writable } from 'node:stream';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { assistantChannel, configuredProviders, runAssistant } from '../assistant.js';
import { AssistantRequestSchema, type AssistantEvent } from '@tragent-janus/protocol';

vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(), spawn: vi.fn(),
}));

const request = () => ({ provider: 'Local', history: [], question: {
  questionId: 'a89e9fbc-975d-45fa-9a64-4ca61f080ca1', prompt: 'Explain',
  market: { venue: 'binance', marketType: 'spot', symbol: 'BTCUSDT' }, timeframe: '1m',
  snapshotVersion: 'a'.repeat(64), asOfMs: null, expiresAt: Date.now() + 30000,
  visibleFromMs: 0, visibleToMs: 100, recentBars: [],
} });
afterEach(() => { vi.unstubAllEnvs(); });

describe('explicit assistant bridge', () => {
  it('accepts only fixed CLI identifiers or configured loopback models', () => {
    expect([...configuredProviders({ JANUS_ASSISTANTS:'codex, bad command,claude' }).keys()]).toEqual(['codex','claude']);
    expect(() => configuredProviders({ JANUS_LOCAL_MODELS:'{"X":{"model":"x","port":12,"url":"remote"}}' })).toThrow();
  });
  it.each(['codex','claude'])('sends %s only the intended stdin and reads the corresponding CLI event format', async cli => {
    const stdoutEvents = cli === 'codex' ? [
      { type: 'item.completed', item: { type: 'agent_message', text: 'Mock answer' } }, { type: 'turn.completed' },
    ] : [
      { type: 'stream_event', event: { delta: { type: 'text_delta', text: 'Mock answer' } } },
      { type: 'result', result: 'Mock answer' },
    ];
    const stdout = Readable.from(stdoutEvents.map(event => Buffer.from(JSON.stringify(event) + '\n')));
    let input = '';
    const child = Object.assign(new EventEmitter(), {
      stdout, stdin: new Writable({ write(chunk, _, done) { input += chunk.toString(); done(); } }),
      exitCode: 0,
    });
    stdout.on('end', () => child.emit('close', 0));
    const spawnMock = vi.mocked(spawn);
    spawnMock.mockReturnValueOnce(child as unknown as ReturnType<typeof spawn>);
    vi.stubEnv('JANUS_ASSISTANTS',cli);
    vi.stubEnv('JANUS_BRIDGE_TOKEN','forbidden');
    vi.stubEnv('ANTHROPIC_API_KEY','qa-only');
    const data = request();
    const q = AssistantRequestSchema.parse({ ...data, provider:cli,
      question:{ ...data.question, screenshot:'data:image/png;base64,AQID', prompt:'QA --test argument' } });
    let output = '';
    await runAssistant(q, new AbortController().signal, (_kind, text) => { output += text; });
    expect(output.trim()).toBe('Mock answer');
    const [command, args, options] = spawnMock.mock.calls.at(-1)!;
    expect(command).toBe(cli);
    expect(args).toContain(cli === 'codex' ? 'read-only' : '--strict-mcp-config');
    expect(JSON.stringify(args)).not.toContain(q.question.prompt);
    expect(input).toContain(q.question.prompt);
    expect(input).not.toContain('forbidden');
    expect(options?.env?.JANUS_BRIDGE_TOKEN).toBeUndefined();
    expect(options?.env?.ANTHROPIC_API_KEY).toBe(cli === 'claude' ? 'qa-only' : undefined);
    expect(options?.shell).toBe(false);
    expect(existsSync(String(options?.cwd))).toBe(false);
  });
  it('aborts in-flight work, blocks replay history and ignores late output', async () => {
    const seen: AssistantEvent[] = [];
    let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; });
    const channel = assistantChannel(event => seen.push(event), async (_, signal, emit) => {
      await promise;
      expect(signal.aborted).toBe(true);
      emit('delta','late');
    });
    const q = request();
    expect(() => channel.start({ ...q, question: { ...q.question, asOfMs: 10 }, history: [{ prompt:'Q', answer:'A' }] })).toThrow();
    channel.start(q);
    expect(() => channel.start(q)).toThrow();
    channel.cancel();
    resolve();
    await promise;
    expect(seen.map(event => event.kind)).toEqual(['activity']);
  });
  it.each(['stop', 'length', 'content_filter'])('treats %s as a final stream state without sending secrets', async reason => {
    let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; });
    let body = '';
    const server = createServer(async (req,res) => {
      for await (const chunk of req) body += chunk;
      res.writeHead(200, { 'content-type':'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"Point ' + 'A"}}]}\n\n');
      res.write('data: {"choices":[{"delta":{"content":"✓"}}]}\n\n');
      res.end('data: ' + JSON.stringify({ choices: [{ finish_reason: reason }] }) + '\n\ndata: [DONE]\n\n');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const addr = server.address();
      vi.stubEnv('JANUS_LOCAL_MODELS', JSON.stringify({ Local:{ model: 'test', port: typeof addr === 'object' && addr?.port } }));
      vi.stubEnv('JANUS_BRIDGE_TOKEN','do-not-send');
      const seen: AssistantEvent[] = [];
      const channel = assistantChannel(event => {
        seen.push(event);
        if (event.kind === 'done' || event.kind === 'error') resolve();
      });
      channel.start(request());
      await promise;
      expect(seen.map(e => e.kind)).toEqual(['activity','delta','delta',reason === 'stop' ? 'done' : 'error']);
      expect(seen[2]?.text).toEqual('✓');
      expect(body).toContain('Explain');
      expect(body).not.toContain('do-not-send');
    } finally { server.close(); }
  });
});
