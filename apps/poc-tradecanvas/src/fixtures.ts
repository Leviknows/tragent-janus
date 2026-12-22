import type { DataFeed, OHLCBar, TimeFrame } from '@tradecanvas/chart';

const HOUR_MS = 3_600_000;
const BASE_TIME_MS = Date.UTC(2025, 0, 1, 0, 0, 0);

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

export function generateBars(
  symbol: string,
  count: number,
  seed: number,
  startPrice: number,
): OHLCBar[] {
  const rand = mulberry32(seed + symbol.length * 131);
  const bars: OHLCBar[] = [];
  let price = startPrice;
  for (let i = 0; i < count; i++) {
    const time = BASE_TIME_MS + i * HOUR_MS;
    const drift = (rand() - 0.495) * (startPrice * 0.012);
    const volSpread = (0.002 + rand() * 0.01) * price;
    const open = Number(price.toFixed(2));
    const close = Number(Math.max(1, open + drift).toFixed(2));
    const high = Number((Math.max(open, close) + rand() * volSpread).toFixed(2));
    const low = Number(Math.max(0.5, Math.min(open, close) - rand() * volSpread).toFixed(2));
    const volume = Number((100 + rand() * 2500).toFixed(2));
    bars.push({ time, open, high, low, close, volume });
    price = close;
  }
  return bars;
}

export function createOfflineFeed(datasets: Record<string, OHLCBar[]>): DataFeed {
  const supportedTimeframes: readonly TimeFrame[] = ['1m', '5m', '15m', '1h', '4h', '1d'];
  return {
    name: 'janus-poc-offline',
    supportedTimeframes,
    pagesBack: false,
    async getBars(request) {
      if (request.before !== undefined) return [];
      const bars = datasets[request.symbol] ?? datasets['BTCUSDT'] ?? [];
      return bars.slice(-request.countBack);
    },
    subscribeBars() {
      return () => {};
    },
    async resolveSymbol(symbol) {
      return {
        symbol,
        description: `${symbol} (Offline PoC)`,
        type: 'crypto',
        exchange: 'POC',
        pricePrecision: 2,
        timeZone: 'UTC',
      };
    },
    async searchSymbols(query) {
      const q = query.trim().toUpperCase();
      return Object.keys(datasets)
        .filter((s) => !q || s.includes(q))
        .map((symbol) => ({
          symbol,
          description: `${symbol} (Offline PoC)`,
          type: 'crypto',
          exchange: 'POC',
          pricePrecision: 2,
          timeZone: 'UTC',
        }));
    },
  };
}
