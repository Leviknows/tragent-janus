import type { PublicTrade } from '@tragent-janus/protocol';

export function compact(value: string) {
  const raw = value.replace(/^0+(?=\d)/, '');
  return raw.includes('.') ? raw.replace(/0+$/, '').replace(/\.$/, '') : raw;
}

// Each response is a complete recent sample. Never append overlapping polls.
// Sum in integer units so balanced levels stay neutral, including 0.1 + 0.2 - 0.3.
export function tradeFootprint(sample: readonly PublicTrade[], limit: number) {
  const trades = sample.slice(0, limit);
  if (!trades.length) return null;
  const digits = Math.max(...trades.map(t => t.size.split('.')[1]?.length ?? 0));
  const quantity = (n: bigint) => Number(n) / 10 ** digits;
  const levels = new Map<string, { price: string; buy: bigint; sell: bigint }>();
  let buy = 0n;
  let sell = 0n;
  let peak = 0n;
  let poc = '';
  for (const trade of trades) {
    const price = compact(trade.price);
    const [whole, fraction = ''] = trade.size.split('.');
    const size = BigInt(whole + fraction.padEnd(digits, '0'));
    const level = levels.get(price) ?? { price, buy: 0n, sell: 0n };
    level[trade.side] += size;
    levels.set(price, level);
    if (trade.side === 'buy') buy += size;
    else sell += size;
  }
  const rows = [...levels.values()].sort((a, b) => Number(b.price) - Number(a.price)).map(level => {
    const total = level.buy + level.sell;
    if (total > peak) { peak = total; poc = level.price; }
    return {
      price: level.price, buy: quantity(level.buy), sell: quantity(level.sell), delta: quantity(level.buy - level.sell),
    };
  });
  return { trades, rows, poc, peak: quantity(peak), buy: quantity(buy), sell: quantity(sell), delta: quantity(buy - sell) };
}
