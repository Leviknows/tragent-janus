import { barOpen, shiftBar, canonicalizeSnapshotInput, type Bar, type BarSnapshot, type MarketRef,
  type Timeframe } from '@tragent-janus/protocol';

const demoScale: Record<string, number> = {
  BTC: 84600, ETH: 3100, SOL: 148, XRP: 2.1, ADA: 0.46, DOGE: 0.14, LINK: 15.5, AVAX: 23.1,
  DOT: 3.24, BNB: 815, SUI: 1.62, OKB: 112,
};

/** No feed, clock or client studies. The same request always produces the same version. */
export async function localFixture(
  market: MarketRef, timeframe: Timeframe, limit = 320, asOfMs: number | null = null,
): Promise<BarSnapshot> {
  const end = barOpen(Date.UTC(2026, 0, 1), timeframe);
  let seed = 17;
  for (const char of [market.venue, market.marketType, market.symbol, timeframe].join(':')) {
    seed = Math.imul(seed ^ char.charCodeAt(0), 16777619);
  }
  const random = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32);
  const base = demoScale[market.symbol.split(/-?USDT/)[0]!] ?? 148;
  const round = (n: number) => Number(n.toFixed(base < 10 ? 5 : 2));
  let price = base;
  const bars: Bar[] = [];
  for (let i = 0; i < 1500; i++) {
    const openMs = shiftBar(end, timeframe, i - 1500);
    if (openMs < 0) continue;
    const closeMs = shiftBar(openMs, timeframe);
    const open = price;
    const drift = Math.sin(i / 27) * 0.0014 + Math.cos(i / 9) * 0.0012;
    const move = drift + (random() - 0.5) * 0.011 + (base - price) / base * 0.018;
    price = round(open * (1 + move));
    const high = round(Math.max(price, open) + base * random() * 0.0028);
    const low = round(Math.min(price, open) - base * random() * 0.0028);
    const volume = round((0.15 + random() + 250 * Math.abs(move)) * 1100);
    if (i >= 1500 - limit && (asOfMs === null || closeMs <= asOfMs)) {
      bars.push({ openMs, closeMs, open, high, low, close: price, volume, closed: true });
    }
  }
  const input = canonicalizeSnapshotInput({ market, timeframe, bars, gaps: [], asOfMs });
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  const snapshotVersion = Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2, '0')).join('');
  return {
    bars,
    meta: {
      market, timeframe, snapshotVersion, asOfMs, generatedAtMs: end,
      fromMs: bars[0]?.openMs ?? 0, toMs: bars.at(-1)?.openMs ?? 0,
      barCount: bars.length, hasUnclosedTail: false, gaps: [],
    },
  };
}
