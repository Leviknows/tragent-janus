import { runGate1Replay } from './gates/gate1Replay';
import { runGate2Drawings } from './gates/gate2Drawings';
import { runGate3GridLocale } from './gates/gate3GridLocale';
import { runGate4Perf } from './gates/gate4Perf';

const stage = document.getElementById('stage')!;
const logEl = document.getElementById('log')!;
const statusEl = document.getElementById('status')!;

function log(label: string, payload: unknown) {
  const text = JSON.stringify(payload, null, 2);
  logEl.textContent = `=== ${label} ===\n${text}\n\n${logEl.textContent}`;
}

async function runWithStatus<T>(label: string, fn: () => Promise<T>): Promise<T> {
  statusEl.textContent = `running ${label}...`;
  try {
    const res = await fn();
    log(label, res);
    statusEl.textContent = `${label} done`;
    return res;
  } catch (err) {
    statusEl.textContent = `${label} failed`;
    log(`${label} ERROR`, String(err));
    throw err;
  }
}

const api = {
  runGate1: () => runWithStatus('G1_REPLAY', () => runGate1Replay(stage)),
  runGate2: () => runWithStatus('G2_DRAWINGS', () => runGate2Drawings(stage)),
  runGate3: (onCapture?: (name: string) => Promise<void>) =>
    runWithStatus('G3_GRID_LOCALE', () => runGate3GridLocale(stage, onCapture)),
  runGate4: () => runWithStatus('G4_PERF', () => runGate4Perf(stage)),
  async runAll(onCapture?: (name: string) => Promise<void>) {
    logEl.textContent = '';
    const g1 = await api.runGate1();
    const g2 = await api.runGate2();
    const g3 = await api.runGate3(onCapture);
    const g4 = await api.runGate4();
    return { g1, g2, g3, g4 };
  },
};

declare global {
  interface Window {
    __JANUS_POC__: typeof api;
  }
}
window.__JANUS_POC__ = api;

document.getElementById('btn-all')?.addEventListener('click', () => void api.runAll());
document.getElementById('btn-g1')?.addEventListener('click', () => void api.runGate1());
document.getElementById('btn-g2')?.addEventListener('click', () => void api.runGate2());
document.getElementById('btn-g3')?.addEventListener('click', () => void api.runGate3());
document.getElementById('btn-g4')?.addEventListener('click', () => void api.runGate4());
