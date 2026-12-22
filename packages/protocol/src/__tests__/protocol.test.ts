import { describe, expect, it } from 'vitest';
import {
  ALL_STRUCTURE_DETECTORS,
  AnalysisOptionsSchema,
  BarSchema,
  BridgeCommandResultSchema,
  BridgeQuoteEventFrameSchema,
  BridgeServerCommandSchema,
  BridgeStreamEventFrameSchema,
  CaptureChartRequestSchema,
  DrawRequestSchema,
  DrawingIRSchema,
  DrawingStoreFileSchema,
  EventMarkOverlaySchema,
  GetBarsRequestSchema,
  GetIndicatorsRequestSchema,
  GetMarketAnalysisRequestSchema,
  GetMarketAnalysisResponseSchema,
  IndicatorSeriesSchema,
  InspectAsOfRequestSchema,
  JanusServiceError,
  MarketQuoteSchema,
  PriceLineOverlaySchema,
  RemoveDrawingRequestSchema,
  ReplayToRequestSchema,
  SearchSymbolsRequestSchema,
  SetMarketRequestSchema,
  SetMarksRequestSchema,
  SnapshotMetaSchema,
  SubscribeBarsRequestSchema,
  SubscribeQuotesRequestSchema,
  SymbolCatalogEntrySchema,
  TIMEFRAME_MS,
  UpdateDrawingRequestSchema,
  ViewportSnapshotSchema,
  WorkbenchRegisterParamsSchema,
  canonicalizeSnapshotInput,
  filterDrawingsForAgent,
  filterDrawingsForReplay,
  formatMarketId,
  parseMarketId,
  type DrawingIR,
} from '../index.js';

const VALID_SHA = 'a'.repeat(64);
const MARKET = { venue: 'binance' as const, marketType: 'perp' as const, symbol: 'BTCUSDT' };

function makeDrawing(overrides: Partial<DrawingIR> & { id: string }): DrawingIR {
  const { meta, ...rest } = overrides;
  return {
    kind: 'trend_line',
    anchors: [
      { timeMs: 1_000, price: 100 },
      { timeMs: 2_000, price: 110 },
    ],
    style: { color: '#3b82f6', lineWidth: 2, lineStyle: 'solid' },
    visible: true,
    locked: false,
    ...rest,
    meta: {
      author: 'owner',
      private: false,
      untrustedText: false,
      createdAtMs: 1_000,
      updatedAtMs: 1_000,
      ...meta,
    },
  };
}

describe('@tragent-janus/protocol', () => {
  it('validates Bar invariants and rejects impossible OHLC bounds', () => {
    expect(
      BarSchema.safeParse({
        openMs: 0,
        closeMs: TIMEFRAME_MS['1h'],
        open: 100,
        high: 105,
        low: 95,
        close: 102,
        volume: 12.5,
        closed: true,
      }).success,
    ).toBe(true);

    // high < close
    expect(
      BarSchema.safeParse({
        openMs: 0,
        closeMs: TIMEFRAME_MS['1h'],
        open: 100,
        high: 101,
        low: 95,
        close: 102,
        volume: 1,
        closed: true,
      }).success,
    ).toBe(false);

    // closeMs <= openMs
    expect(
      BarSchema.safeParse({
        openMs: 1000,
        closeMs: 1000,
        open: 100,
        high: 100,
        low: 100,
        close: 100,
        volume: 0,
        closed: false,
      }).success,
    ).toBe(false);
  });

  it('validates SnapshotMeta SHA-256 format and deterministic canonicalization', () => {
    expect(
      SnapshotMetaSchema.safeParse({
        snapshotVersion: VALID_SHA,
        market: MARKET,
        timeframe: '1h',
        fromMs: 0,
        toMs: 3_600_000,
        asOfMs: null,
        barCount: 1,
        hasUnclosedTail: false,
        gaps: [],
        generatedAtMs: 4_000_000,
      }).success,
    ).toBe(true);

    expect(
      SnapshotMetaSchema.safeParse({
        snapshotVersion: 'not-a-sha256',
        market: MARKET,
        timeframe: '1h',
        fromMs: 0,
        toMs: 3_600_000,
        asOfMs: null,
        barCount: 1,
        hasUnclosedTail: false,
        gaps: [],
        generatedAtMs: 4_000_000,
      }).success,
    ).toBe(false);

    const bars = [
      {
        openMs: 0,
        closeMs: 3_600_000,
        open: 100,
        high: 105,
        low: 99,
        close: 103,
        volume: 42,
        closed: true,
      },
    ];
    const c1 = canonicalizeSnapshotInput({ market: MARKET, timeframe: '1h', asOfMs: null, bars, gaps: [] });
    const c2 = canonicalizeSnapshotInput({ market: MARKET, timeframe: '1h', asOfMs: null, bars, gaps: [] });
    expect(c1).toBe(c2);
  });

  it('round-trips DrawingIR and DrawingStoreFile JSON with author & privacy metadata', () => {
    const drawing = makeDrawing({
      id: 'd-agent-1',
      text: 'Breakout level <script>',
      meta: {
        author: 'agent',
        private: false,
        untrustedText: true,
        createdAtMs: 2_000,
        updatedAtMs: 2_500,
        asOfMs: 2_000,
        tag: 'smc',
      },
    });

    const parsed = DrawingIRSchema.parse(JSON.parse(JSON.stringify(drawing)));
    expect(parsed).toEqual(drawing);

    const store = DrawingStoreFileSchema.parse({
      schemaVersion: 1,
      market: MARKET,
      timeframe: '15m',
      drawings: [drawing],
    });
    expect(store.drawings).toHaveLength(1);
    expect(store.drawings[0]?.meta.author).toBe('agent');
    expect(store.drawings[0]?.meta.untrustedText).toBe(true);
  });

  it('filters future drawings strictly during replay (anchor and meta.asOfMs)', () => {
    const past = makeDrawing({
      id: 'past',
      anchors: [{ timeMs: 1_000, price: 100 }],
      meta: { author: 'owner', private: false, untrustedText: false, createdAtMs: 1, updatedAtMs: 1, asOfMs: 1_000 },
    });
    const futureAnchor = makeDrawing({
      id: 'future-anchor',
      anchors: [
        { timeMs: 1_000, price: 100 },
        { timeMs: 2_500, price: 120 },
      ],
      meta: { author: 'owner', private: false, untrustedText: false, createdAtMs: 1, updatedAtMs: 1, asOfMs: 1_500 },
    });
    const futureMeta = makeDrawing({
      id: 'future-meta',
      anchors: [{ timeMs: 1_000, price: 100 }],
      meta: { author: 'agent', private: false, untrustedText: true, createdAtMs: 3_000, updatedAtMs: 3_000, asOfMs: 3_000 },
    });

    const all = [past, futureAnchor, futureMeta];
    expect(filterDrawingsForReplay(all, null).map((d) => d.id)).toEqual([
      'past',
      'future-anchor',
      'future-meta',
    ]);
    expect(filterDrawingsForReplay(all, 2_000).map((d) => d.id)).toEqual(['past']);
  });

  it('isolates private sketches from agent/MCP reads', () => {
    const pubOwner = makeDrawing({ id: 'pub-owner' });
    const privOwner = makeDrawing({
      id: 'priv-owner',
      meta: { author: 'owner', private: true, untrustedText: false, createdAtMs: 1, updatedAtMs: 1 },
    });
    const pubMcp = makeDrawing({
      id: 'pub-mcp',
      meta: { author: 'mcp', private: false, untrustedText: true, createdAtMs: 1, updatedAtMs: 1 },
    });

    expect(filterDrawingsForAgent([pubOwner, privOwner, pubMcp]).map((d) => d.id)).toEqual([
      'pub-owner',
      'pub-mcp',
    ]);
  });

  it('validates IndicatorSeries, overlays, and ViewportSnapshot schemas', () => {
    const series = IndicatorSeriesSchema.parse({
      spec: {
        id: 'vegas-main',
        kind: 'vegas',
        params: { fast: 12, mid: 144, slow: 169 },
        source: 'canonical',
        pane: 'overlay',
      },
      snapshotVersion: VALID_SHA,
      points: [{ openMs: 0, values: { ema12: 101.2, ema144: null, ema169: null } }],
    });

    expect(
      PriceLineOverlaySchema.safeParse({
        id: 'pl-1',
        price: 100.5,
        label: 'Entry',
        role: 'entry',
        untrustedText: false,
      }).success,
    ).toBe(true);

    expect(
      EventMarkOverlaySchema.safeParse({
        id: 'mk-1',
        timeMs: 1_000,
        label: 'B',
        title: 'External fill marker',
        group: 'fills',
        kind: 'fill',
        untrustedText: true,
      }).success,
    ).toBe(true);

    expect(
      ViewportSnapshotSchema.safeParse({
        snapshotVersion: VALID_SHA,
        market: MARKET,
        timeframe: '1h',
        visibleFromMs: 0,
        visibleToMs: 10_000,
        priceMin: 95,
        priceMax: 110,
        replay: { active: true, asOfMs: 5_000, playing: false, speed: 1, snapshotVersion: VALID_SHA },
        indicators: [series],
        drawings: [makeDrawing({ id: 'd1' })],
      }).success,
    ).toBe(true);
  });

  it('validates MarketCoreService request schemas and JanusServiceError', () => {
    const barsReq = GetBarsRequestSchema.parse({ market: MARKET, timeframe: '1h' });
    expect(barsReq.limit).toBe(200);
    expect(barsReq.includeUnclosed).toBe(true);

    const bySnap = GetIndicatorsRequestSchema.parse({
      snapshotVersion: VALID_SHA,
      indicators: [{ kind: 'ema', params: { period: 20 } }],
    });
    expect('snapshotVersion' in bySnap).toBe(true);

    const byQuery = GetIndicatorsRequestSchema.parse({
      market: MARKET,
      timeframe: '15m',
      limit: 120,
      indicators: [{ kind: 'vegas' }],
    });
    expect('market' in byQuery).toBe(true);

    const invalidEmpty = GetIndicatorsRequestSchema.safeParse({
      snapshotVersion: VALID_SHA,
      indicators: [],
    });
    expect(invalidEmpty.success).toBe(false);

    const inspectReq = InspectAsOfRequestSchema.parse({
      market: MARKET,
      timeframe: '1h',
      asOfMs: 1_700_000_000_000,
    });
    expect(inspectReq.limit).toBe(200);
    expect(inspectReq.indicators).toEqual([]);

    const err = new JanusServiceError('RATE_LIMITED', 'slow down', 429, { retryAfterMs: 1000 });
    expect(err.code).toBe('RATE_LIMITED');
    expect(err.statusCode).toBe(429);
    expect(err.details).toEqual({ retryAfterMs: 1000 });
  });

  it('validates M2 workbench command and MCP write tool schemas', () => {
    expect(SetMarketRequestSchema.parse({ market: MARKET, timeframe: '4h' }).limit).toBe(200);
    expect(CaptureChartRequestSchema.parse({}).pixelRatio).toBe(2);
    expect(
      DrawRequestSchema.parse({
        kind: 'horizontal_line',
        anchors: [{ timeMs: 1_000, price: 100 }],
      }).author,
    ).toBe('mcp');
    expect(
      UpdateDrawingRequestSchema.parse({
        id: 'd1',
        patch: { text: 'Updated note' },
      }).caller,
    ).toBe('mcp');
    expect(RemoveDrawingRequestSchema.parse({ id: 'd1' }).caller).toBe('mcp');
    expect(SetMarksRequestSchema.parse({ priceLines: [] }).replace).toBe(true);
    expect(ReplayToRequestSchema.parse({ asOfMs: 5_000 }).asOfMs).toBe(5_000);
    expect(WorkbenchRegisterParamsSchema.parse({ clientId: 'wb-1' }).capabilities).toEqual([]);

    const cmd = BridgeServerCommandSchema.parse({
      type: 'command',
      commandId: 'cmd-1',
      command: 'draw',
      payload: { ok: true },
    });
    expect(cmd.command).toBe('draw');

    const fail = BridgeCommandResultSchema.parse({
      type: 'command_result',
      commandId: 'cmd-1',
      ok: false,
      error: { code: 'PRIVACY_VIOLATION', message: 'private owner sketch' },
    });
    expect(fail.ok).toBe(false);
  });

  it('validates M3 marketId helpers, analysis, catalog, and stream frame schemas', () => {
    expect(formatMarketId({ venue: 'binance', marketType: 'spot', symbol: 'btcusdt' })).toBe('BINANCE:BTCUSDT');
    expect(formatMarketId({ venue: 'binance', marketType: 'perp', symbol: 'ETHUSDT' })).toBe('BINANCE_PERP:ETHUSDT');
    expect(formatMarketId({ venue: 'okx', marketType: 'spot', symbol: 'BTC-USDT' })).toBe('OKX:BTC-USDT');
    expect(formatMarketId({ venue: 'okx', marketType: 'perp', symbol: 'SOL-USDT-SWAP' })).toBe('OKX_PERP:SOL-USDT-SWAP');

    expect(parseMarketId('BTCUSDT')).toEqual({ venue: 'binance', marketType: 'spot', symbol: 'BTCUSDT' });
    expect(parseMarketId('BINANCE_PERP:ETHUSDT')).toEqual({ venue: 'binance', marketType: 'perp', symbol: 'ETHUSDT' });
    expect(parseMarketId('OKX:BTC-USDT')).toEqual({ venue: 'okx', marketType: 'spot', symbol: 'BTC-USDT' });
    expect(parseMarketId('OKX_PERP:SOL-USDT-SWAP')).toEqual({ venue: 'okx', marketType: 'perp', symbol: 'SOL-USDT-SWAP' });
    expect(() => parseMarketId('UNKNOWN:BTCUSDT')).toThrow();
    expect(() => parseMarketId('BINANCE:')).toThrow();

    const opts = AnalysisOptionsSchema.parse({});
    expect(opts.detectors).toEqual(ALL_STRUCTURE_DETECTORS);
    expect(opts.maxItemsPerDetector).toBe(50);

    const bySnap = GetMarketAnalysisRequestSchema.parse({ snapshotVersion: VALID_SHA });
    expect('snapshotVersion' in bySnap).toBe(true);
    const byQuery = GetMarketAnalysisRequestSchema.parse({ market: MARKET, timeframe: '1h' });
    expect('market' in byQuery).toBe(true);

    const meta = {
      snapshotVersion: VALID_SHA,
      market: MARKET,
      timeframe: '1h' as const,
      fromMs: 0,
      toMs: 3_600_000,
      asOfMs: null,
      barCount: 1,
      hasUnclosedTail: false,
      gaps: [],
      generatedAtMs: 4_000_000,
    };
    const analysisRes = GetMarketAnalysisResponseSchema.parse({
      meta,
      candlePatterns: [
        {
          index: 0,
          openMs: 0,
          id: 'doji',
          name: 'Doji',
          short: 'Doji',
          direction: 'neutral',
          kind: 'indecision',
          bars: 1,
        },
      ],
      sessionVolumeProfiles: [
        {
          startIndex: 0,
          endIndex: 0,
          startOpenMs: 0,
          endOpenMs: 0,
          sessionTimeMs: 0,
          low: 95,
          high: 105,
          rowHeight: 1,
          totalVolume: 100,
          poc: 100,
          valueAreaLow: 98,
          valueAreaHigh: 102,
          valueAreaRows: [2, 6],
          rowCount: 10,
        },
      ],
    });
    expect(analysisRes.candlePatterns).toHaveLength(1);
    expect(analysisRes.sessionVolumeProfiles?.[0]?.valueAreaRows).toEqual([2, 6]);

    expect(SymbolCatalogEntrySchema.parse({
      marketId: 'BINANCE:BTCUSDT',
      market: { venue: 'binance', marketType: 'spot', symbol: 'BTCUSDT' },
      description: 'Bitcoin / Tether',
      exchange: 'Binance',
    }).type).toBe('crypto');

    const quote = MarketQuoteSchema.parse({
      marketId: 'BINANCE:BTCUSDT',
      market: { venue: 'binance', marketType: 'spot', symbol: 'BTCUSDT' },
      last: 90_000,
      changePercent: 2.5,
      timeMs: 4_000_000,
    });
    expect(SubscribeBarsRequestSchema.parse({ market: MARKET, timeframe: '1h' }).limit).toBe(320);
    expect(SubscribeQuotesRequestSchema.parse({ markets: [MARKET] }).markets).toHaveLength(1);
    expect(SearchSymbolsRequestSchema.parse({}).limit).toBe(40);

    const streamFrame = BridgeStreamEventFrameSchema.parse({
      type: 'stream_event',
      subscriptionId: 'sub-1',
      event: {
        type: 'live_bar',
        market: MARKET,
        timeframe: '1h',
        bar: { openMs: 0, closeMs: TIMEFRAME_MS['1h'], open: 100, high: 105, low: 95, close: 102, volume: 10, closed: false },
        meta,
      },
    });
    expect(streamFrame.event.type).toBe('live_bar');

    const quoteFrame = BridgeQuoteEventFrameSchema.parse({
      type: 'quote_event',
      subscriptionId: 'q-1',
      quotes: [quote],
    });
    expect(quoteFrame.quotes).toHaveLength(1);
  });
});
