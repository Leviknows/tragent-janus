function svgUri(size: 24 | 32, content: string): string {
  // Standalone SVG images need the XML namespace. It identifies the format, never a resource to load.
  const dimensions = `width="${size}" height="${size}" viewBox="0 0 ${size} ${size}"`;
  const svg = `<svg xmlns="http&#58;//www.w3.org/2000/svg" ${dimensions}>${content}</svg>`;
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
}

const diamond = '<path d="M12 1l6 6-2.4 2.4L12 5.8 8.4 9.4 6 7z' +
  'M1 12l2.5-2.5L6 12l-2.5 2.5zM9 12l3-3 3 3-3 3zM18 12l2.5-2.5L23 12l-2.5 2.5z' +
  'M6 17l2.4-2.4 3.6 3.6 3.6-3.6L18 17l-6 6z"/>';
const venues = {
  binance: svgUri(24, `<rect width="24" height="24" rx="5" fill="#181a20"/><g fill="#fcd535">${diamond}</g>`),
  okx: svgUri(24, '<rect width="24" height="24" rx="5" fill="#fff"/>' +
    '<path d="M3 3h6v6H3zM15 3h6v6h-6zM9 9h6v6H9zM3 15h6v6H3zM15 15h6v6h-6z"/>'),
};

export function resolveVenueIconDataUri(venue: 'binance' | 'okx'): string {
  return venues[venue];
}

function sixfold(shape: string): string {
  return [0, 60, 120, 180, 240, 300].map(angle => `<g transform="rotate(${angle} 16 16)">${shape}</g>`).join('');
}

type Badge = [background: string, glyph: string];
const badges: Record<string, Badge> = {
  BTC: ['#f7931a',
    '<path transform="rotate(14 16 16)" fill-rule="evenodd" d="M9 8h4V5h2v3h2V5h2v3.2' +
    'c5 1 5.3 6 2 7.4 4.6 1.6 3.8 7.5-2 8.2V27h-2v-3h-2v3h-2v-3H9v-2.5h2V10.5H9z' +
    'M15 10.5v4.2h1.8c4.2 0 4.2-4.2 0-4.2zM15 17v4.5h2.2c5 0 5-4.5 0-4.5z"/>'],
  ETH: ['#627eea',
    '<path d="M16 4 9 16l7 4zM9 17.5 16 28v-6z"/><path opacity=".65" d="M16 4l7 12-7 4zM23 17.5 16 28v-6z"/>'],
  SOL: ['#101015',
    '<path fill="#14f195" d="M10 7h16l-4 4H6z"/><path fill="#49c6d6" d="M6 14h16l4 4H10z"/>' +
    '<path fill="#a16af7" d="M10 21h16l-4 4H6z"/>'],
  XRP: ['#23292f',
    '<path fill="none" stroke="#fff" stroke-width="2.6" d="m6 7 6 5q4 4 8 0l6-5M6 25l6-5q4-4 8 0l6 5"/>'],
  DOGE: ['#c2a633', '<path fill="none" stroke="#fff" stroke-width="3" d="M12 8h4a8 8 0 1 1 0 16h-4zM8 16h11"/>'],
  ADA: ['#0033ad', sixfold('<circle cx="16" cy="11.5" r="1.8"/><circle cx="20" cy="9" r="1.3"/><circle cx="16" cy="5" r="1"/>')],
  LINK: ['#2a5ada', '<path fill="none" stroke="#fff" stroke-width="3.5" d="m16 6 9 5v10l-9 5-9-5V11z"/>'],
  AVAX: ['#e84142', '<path d="M16 5 5 24h9l6-11zM22 16l-5 8h10z"/>'],
  DOT: ['#e6007a', sixfold('<ellipse cx="16" cy="7" rx="4.1" ry="2.5"/>')],
  BNB: ['#f0b90b', `<g transform="translate(4 4)">${diamond}</g>`],
  SUI: ['#4da2ff', '<path fill="none" stroke="#fff" stroke-width="2.2" d="M16 5Q8 15 8 19a8 8 0 0 0 16 0Q24 15 16 5zM9 16c8-3 8 8 15 4"/>'],
  ARB: ['#213147',
    '<path d="M8 20 13 9h3l-6 13zm4 3 6-14h3l-7 16z"/>' +
    '<path fill="#28a0f0" d="m16 20 2-4 4 8-3 1zm3-6 2-4 4 9-2 3z"/>' +
    '<path fill="none" stroke="#9dcced" stroke-width="2" d="m16 5 10 6v10l-10 6-10-6V11z"/>'],
  OP: ['#ff0420',
    '<g transform="translate(3 0) skewX(-10)" fill="none" stroke="#fff" stroke-width="3">' +
    '<rect x="6" y="10" width="8" height="12" rx="4"/><path d="M19 23V10h4a3.5 3.5 0 0 1 0 7h-4"/></g>'],
  LTC: ['#345d9d', '<path d="M14 6h5l-3 9 5-2-1 3-5 2-1 4h10l-1 4H8l2-6-3 1 1-3 3-1z"/>'],
  TON: ['#0098ea',
    '<path fill="none" stroke="#fff" stroke-width="2.3" stroke-linejoin="round" d="M7 9h18L16 25zM16 9v16"/>'],
  PEPE: ['#398344',
    '<path fill="#87c950" d="M5 19Q3 5 15 9q11-6 12 10c1 10-22 10-22 0"/>' +
    '<path stroke="#fff" stroke-width="6" stroke-linecap="round" d="M11 14h2m6 0h2"/>' +
    '<path stroke="#203727" stroke-width="3" stroke-linecap="round" d="M13 14h.1m7.9 0h.1"/>' +
    '<path fill="none" stroke="#b43f29" stroke-width="2.5" d="M8 20q7 5 16 0"/>'],
  SHIB: ['#f4511e',
    '<path fill="#ffb13b" d="M5 6l7 5q4-1 8 0l7-5-1 15q-10 13-20 0z"/>' +
    '<path d="M6 20l6 1 4-3 4 3 6-1q-10 15-20 0"/><path fill="#241f21" d="m9 15 5 2-3 1zm14 0-5 2 3 1zm-10 6h6l-3 3z"/>'],
};

export function extractBaseAsset(ticker: string): string {
  const pair = ticker.slice(ticker.lastIndexOf(':') + 1).trim().toUpperCase()
    .replace(/\.P(?:ERP)?$/, '').replace(/[-_]SWAP$/, '');
  // Prefer a known base for ambiguous pairs such as SHIBUSD and BNBUSD.
  if (pair.endsWith('BUSD') && Object.hasOwn(badges, pair.slice(0, -3))) return pair.slice(0, -3);
  const base = pair.replace(/(?:USDT|USDC|FDUSD|BUSD|USD)$/, '') || pair;
  return base.replace(/[^\p{L}\p{N}]/gu, '');
}

const palette = ['#0f766e', '#4338ca', '#9d174d', '#0369a1', '#b45309', '#7e22ce', '#475569', '#047857'];
const assetIcons = new Map<string, string>();

function fallbackBadge(asset: string): Badge {
  let hash = 0;
  for (let i = 0; i < asset.length; i++) hash = (Math.imul(hash, 31) + asset.charCodeAt(i)) >>> 0;
  // Only letters and numbers from the normalized base can enter the SVG text.
  const letters = Array.from(asset || '?').slice(0, 3);
  const size = letters.length === 1 ? 18 : letters.length === 2 ? 14 : 10;
  const text = '<text x="16" y="16" dy=".35em" text-anchor="middle" font-family="system-ui,sans-serif" ' +
    `font-weight="700" font-size="${size}">${letters.join('')}</text>`;
  return [palette[hash % palette.length]!, text];
}

export function resolveAssetIconDataUri(ticker: string): string {
  const asset = extractBaseAsset(ticker);
  const cached = assetIcons.get(asset);
  if (cached) return cached;
  const [color, glyph] = badges[asset] ?? fallbackBadge(asset);
  const uri = svgUri(32, `<circle cx="16" cy="16" r="16" fill="${color}"/><g fill="#fff">${glyph}</g>`);
  assetIcons.set(asset, uri);
  return uri;
}

export function defaultResolveSymbolIcon(symbol: { ticker: string; prefix?: string; provider?: string }): string {
  return resolveAssetIconDataUri(symbol.ticker);
}
