import type { VelaAdapter } from '@tragent-janus/adapter-vela';
import { makeIconSvg } from './panel';

interface PlaybackOptions {
  adapter: VelaAdapter;
  step(delta: number): Promise<void>;
  exit(): Promise<void>;
  notify(message: string): void;
}

/** Step through the same bounded reads as the manual controls. Never queue a second seek. */
export function createReplayControls({ adapter, step, exit, notify }: PlaybackOptions) {
  const bar = document.createElement('div');
  bar.className = 'janus-playback';
  bar.role = 'group';
  bar.setAttribute('aria-label', '历史回放控制');
  const clock = document.createElement('time');
  const speed = document.createElement('select');
  speed.setAttribute('aria-label', '回放速度');
  for (const n of [0.5, 1, 2, 4]) speed.add(new Option(n + '×', String(n), n === 1, n === 1));
  const back = button('后退一根', ['M4 4v12M16 4 7 10l9 6Z'], () => manual(-1));
  const play = button('播放', ['M5 4 16 10 5 16Z'], () => {
    if (running) pause();
    else { running = true; render(); void advance(1); }
  });
  const forward = button('前进一根', ['M16 4v12M4 4l9 6-9 6Z'], () => manual(1));
  const quit = button('退出回放', ['M5 5l10 10M5 15 15 5'], () => manual(0));
  bar.append(clock, back, play, forward, speed, quit);
  let running = false;
  let busy = false;
  let timer = 0;
  let host: HTMLElement | undefined;
  let undock: (() => void) | undefined;

  function button(name: string, paths: string[], click: () => void) {
    const b = document.createElement('button');
    b.type = 'button';
    b.setAttribute('aria-label', name);
    b.title = name;
    b.append(makeIconSvg(paths));
    b.onclick = click;
    return b;
  }
  function pause() {
    running = false;
    clearTimeout(timer);
    render();
  }
  function render() {
    const { active, asOfMs } = adapter.getReplayState();
    const ctx = adapter.getWidgetContext();
    if (!active || asOfMs === null || !ctx) {
      clearTimeout(timer);
      running = false;
      undock?.();
      undock = undefined;
      host = undefined;
      return;
    }
    if (ctx.host !== host) {
      undock?.();
      host = ctx.host;
      undock = ctx.dockStrip(bar);
    }
    adapter.setPlaybackStatus(running, Number(speed.value));
    clock.dateTime = new Date(asOfMs).toISOString();
    clock.textContent = clock.dateTime.slice(5, 16).replace('T', ' ') + ' UTC';
    clock.title = clock.dateTime;
    const name = running ? '暂停' : '播放';
    if (play.title !== name) {
      play.title = name;
      play.setAttribute('aria-label', name);
      play.replaceChildren(makeIconSvg([running ? 'M6 4v12M14 4v12' : 'M5 4 16 10 5 16Z']));
    }
    back.disabled = forward.disabled = quit.disabled = busy;
    play.disabled = busy && !running;
  }
  async function advance(delta: number) {
    if (busy || !adapter.getReplayState().active) return;
    busy = true;
    render();
    try {
      if (delta) await step(delta);
      else await exit();
    } catch (error) {
      running = false;
      notify(error instanceof Error ? error.message : '无法调整回放');
    } finally {
      busy = false;
      render();
      if (running) timer = window.setTimeout(() => void advance(1), 1000 / Number(speed.value));
    }
  }
  function manual(delta: number) {
    pause();
    void advance(delta);
  }
  function visibility() { if (document.hidden) pause(); }
  document.addEventListener('visibilitychange', visibility);
  speed.onchange = render;
  return {
    render, pause, manual,
    destroy() {
      document.removeEventListener('visibilitychange', visibility);
      running = false;
      clearTimeout(timer);
      undock?.();
      host = undefined;
      undock = undefined;
    },
  };
}
