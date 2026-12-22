import type { CanonicalPocBundle } from './fixtures';
import { runGate1Locale } from './gates/gate1Locale';
import { runGate2Replay } from './gates/gate2Replay';
import { runGate3PrivacyCapture, type SavedImageInfo } from './gates/gate3PrivacyCapture';
import { runGate4CanonicalIndicators } from './gates/gate4CanonicalIndicators';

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
    log(`${label} ERROR`, err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err));
    throw err;
  }
}

export type CaptureFn = (name: string) => Promise<void>;
export type SaveDataUrlFn = (name: string, dataUrl: string) => Promise<SavedImageInfo>;

const api = {
  runGate1: (onCapture?: CaptureFn) => runWithStatus('G1_LOCALE', () => runGate1Locale(stage, onCapture)),
  runGate2: (onCapture?: CaptureFn) => runWithStatus('G2_REPLAY', () => runGate2Replay(stage, onCapture)),
  runGate3: (onCapture?: CaptureFn, onSaveDataUrl?: SaveDataUrlFn) =>
    runWithStatus('G3_PRIVACY_CAPTURE', () => runGate3PrivacyCapture(stage, onCapture, onSaveDataUrl)),
  runGate4: (bundle?: CanonicalPocBundle, onCapture?: CaptureFn) =>
    runWithStatus('G4_CANONICAL_INDICATORS', () => runGate4CanonicalIndicators(stage, bundle, onCapture)),
  async runAll(opts?: {
    bundle?: CanonicalPocBundle;
    onCapture?: CaptureFn;
    onSaveDataUrl?: SaveDataUrlFn;
  }) {
    logEl.textContent = '';
    const g1 = await api.runGate1(opts?.onCapture);
    const g2 = await api.runGate2(opts?.onCapture);
    const g3 = await api.runGate3(opts?.onCapture, opts?.onSaveDataUrl);
    const g4 = await api.runGate4(opts?.bundle, opts?.onCapture);
    return { g1, g2, g3, g4 };
  },
};

declare global {
  interface Window {
    __JANUS_VELA_POC__: typeof api;
  }
}
window.__JANUS_VELA_POC__ = api;

document.getElementById('btn-all')?.addEventListener('click', () => void api.runAll());
document.getElementById('btn-g1')?.addEventListener('click', () => void api.runGate1());
document.getElementById('btn-g2')?.addEventListener('click', () => void api.runGate2());
document.getElementById('btn-g3')?.addEventListener('click', () => void api.runGate3());
document.getElementById('btn-g4')?.addEventListener('click', () => void api.runGate4());
