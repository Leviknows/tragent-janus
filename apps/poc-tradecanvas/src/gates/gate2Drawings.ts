import { Chart } from '@tradecanvas/chart';
import { generateBars } from '../fixtures';
import { clearStage, createBox, waitFrames } from '../utils';

export async function runGate2Drawings(stage: HTMLElement) {
  clearStage(stage);
  const bars = generateBars('BTCUSDT', 200, 2002, 60_000);
  const box = createBox(stage, 1000, 560);
  const chart = new Chart(box, { theme: 'dark', width: 1000, height: 560 });
  chart.setData(bars);
  await waitFrames(2);

  // 1. Create with rich author metadata
  const ownerMeta = {
    author: 'owner',
    private: true,
    untrustedText: false,
    createdAtMs: bars[50]!.time,
    updatedAtMs: bars[50]!.time,
    tag: 'thesis',
  };
  const agentMeta = {
    author: 'agent',
    private: false,
    untrustedText: true,
    createdAtMs: bars[90]!.time,
    updatedAtMs: bars[90]!.time,
    tag: 'support',
  };

  const idOwner = chart.addDrawing({
    type: 'horizontalLine',
    anchors: [{ time: bars[50]!.time, price: bars[50]!.close }],
    style: { color: '#eab308', lineWidth: 2, lineStyle: 'dashed' },
    name: 'owner-private-level',
    meta: ownerMeta,
  });
  const idAgent = chart.addDrawing({
    type: 'trendLine',
    anchors: [
      { time: bars[60]!.time, price: bars[60]!.low },
      { time: bars[110]!.time, price: bars[110]!.high },
    ],
    style: { color: '#3b82f6', lineWidth: 2, lineStyle: 'solid' },
    name: 'agent-trendline',
    meta: agentMeta,
  });

  const afterCreate = chart.getDrawings();
  const agentAfterCreate = afterCreate.find((d) => d.id === idAgent);
  const ownerAfterCreate = afterCreate.find((d) => d.id === idOwner);

  // 2. Incremental update of anchors & style -> does existing meta survive?
  const updatedOk = idAgent
    ? chart.updateDrawing(idAgent, {
        anchors: [
          { time: bars[65]!.time, price: bars[65]!.low },
          { time: bars[115]!.time, price: bars[115]!.high },
        ],
        style: { color: '#22c55e', lineWidth: 3 },
      })
    : false;
  const agentAfterUpdate = chart.getDrawings().find((d) => d.id === idAgent);

  // 3. Test whether updateDrawing accepts `meta` directly (not in DrawingPatch type)
  const mutatedMeta = { ...agentMeta, author: 'mcp', tag: 'mutated' };
  const updateMetaCallOk = idAgent
    ? chart.updateDrawing(idAgent, { meta: mutatedMeta } as unknown as Parameters<Chart['updateDrawing']>[1])
    : false;
  const agentAfterMetaPatch = chart.getDrawings().find((d) => d.id === idAgent);

  // 4. Undo / Redo after style+anchor update
  const undoOk = chart.undo(); // undoes the meta-patch call if it recorded an entry
  // Undo until agent color reverts to #3b82f6 (track steps)
  let undoStepsToRevert = undoOk ? 1 : 0;
  let reverted = chart.getDrawings().find((d) => d.id === idAgent)?.style.color === '#3b82f6';
  while (!reverted && undoStepsToRevert < 5 && chart.getUndoRedoState().canUndo) {
    chart.undo();
    undoStepsToRevert++;
    reverted = chart.getDrawings().find((d) => d.id === idAgent)?.style.color === '#3b82f6';
  }
  const agentAfterUndo = chart.getDrawings().find((d) => d.id === idAgent);

  let redoSteps = 0;
  while (chart.getDrawings().find((d) => d.id === idAgent)?.style.color !== '#22c55e' && redoSteps < 5 && chart.getUndoRedoState().canRedo) {
    chart.redo();
    redoSteps++;
  }
  const agentAfterRedo = chart.getDrawings().find((d) => d.id === idAgent);

  // 5. Remove + Undo -> does meta survive deletion restore?
  if (idOwner) chart.removeDrawing(idOwner);
  const ownerGone = !chart.getDrawings().some((d) => d.id === idOwner);
  chart.undo();
  const ownerAfterRemoveUndo = chart.getDrawings().find((d) => d.id === idOwner);

  // 6. Raw JSON round-trip via getDrawings() -> JSON -> setDrawings() + undo stack impact
  const undoBeforeSetDrawings = chart.getUndoRedoState();
  const rawJson = JSON.stringify(chart.getDrawings());
  const parsedDrawings = JSON.parse(rawJson);
  chart.setDrawings(parsedDrawings);
  const undoAfterSetDrawings = chart.getUndoRedoState();
  const agentAfterJsonRoundTrip = chart.getDrawings().find((d) => d.id === idAgent);

  // 7. Native Chart.saveState() / loadState() JSON round-trip
  const stateJson = chart.saveState();
  const box2 = createBox(stage, 640, 360);
  const chart2 = new Chart(box2, { theme: 'dark', width: 640, height: 360 });
  chart2.setData(bars);
  let stateRoundTripMetaPreserved = false;
  let stateRoundTripCount = 0;
  if (stateJson) {
    chart2.loadState(stateJson);
    await waitFrames(2);
    const loaded = chart2.getDrawings();
    stateRoundTripCount = loaded.length;
    const reloadedAgent = loaded.find((d) => d.id === idAgent);
    stateRoundTripMetaPreserved = JSON.stringify(reloadedAgent?.meta) === JSON.stringify(agentMeta);
  }
  chart2.destroy();
  box2.remove();

  // 8. Sidecar metadata pattern (adapter keeps Map<engineId, meta> without calling setDrawings)
  const sidecar = new Map<string, Record<string, unknown>>();
  if (idAgent) {
    sidecar.set(idAgent, { ...agentMeta });
    sidecar.set(idAgent, { ...sidecar.get(idAgent), author: 'mcp', tag: 'sidecar-updated' });
  }
  const undoStateBeforeSidecarUpdate = chart.getUndoRedoState();
  const sidecarUpdatedAuthor = idAgent ? sidecar.get(idAgent)?.['author'] : null;

  chart.destroy();

  return {
    gate: 'G2_DRAWINGS_CRUD_META_UNDO',
    create: {
      idOwner,
      idAgent,
      ownerMetaPreserved: JSON.stringify(ownerAfterCreate?.meta) === JSON.stringify(ownerMeta),
      agentMetaPreserved: JSON.stringify(agentAfterCreate?.meta) === JSON.stringify(agentMeta),
    },
    incrementalUpdate: {
      updatedOk,
      colorChangedToGreen: agentAfterUpdate?.style.color === '#22c55e',
      existingMetaPreserved: JSON.stringify(agentAfterUpdate?.meta) === JSON.stringify(agentMeta),
    },
    directMetaPatchSupport: {
      updateCallReturned: updateMetaCallOk,
      metaActuallyMutated: agentAfterMetaPatch?.meta?.['author'] === 'mcp',
      observedMetaAfterPatch: agentAfterMetaPatch?.meta ?? null,
    },
    undoRedo: {
      undoStepsToRevert,
      undoRevertedColor: reverted,
      metaSurvivedUndo: JSON.stringify(agentAfterUndo?.meta) === JSON.stringify(agentMeta),
      redoSteps,
      redoRestoredGreen: agentAfterRedo?.style.color === '#22c55e',
      metaSurvivedRedo: JSON.stringify(agentAfterRedo?.meta) === JSON.stringify(agentMeta),
    },
    removeAndUndo: {
      ownerGoneAfterRemove: ownerGone,
      ownerRestoredAfterUndo: Boolean(ownerAfterRemoveUndo),
      ownerMetaSurvivedRemoveUndo: JSON.stringify(ownerAfterRemoveUndo?.meta) === JSON.stringify(ownerMeta),
    },
    drawingsJsonRoundTrip: {
      count: parsedDrawings.length,
      metaPreserved: JSON.stringify(agentAfterJsonRoundTrip?.meta) === JSON.stringify(agentMeta),
      undoBeforeSetDrawings,
      undoAfterSetDrawings,
      setDrawingsClearsUndoStack: undoBeforeSetDrawings.canUndo && !undoAfterSetDrawings.canUndo,
    },
    chartSaveLoadStateRoundTrip: {
      saveStateReturnedJson: Boolean(stateJson),
      saveStateBytes: stateJson ? stateJson.length : 0,
      stateRoundTripCount,
      stateRoundTripMetaPreserved,
    },
    sidecarMetaPattern: {
      sidecarUpdatedAuthor,
      undoStateUnchanged:
        undoStateBeforeSidecarUpdate.canUndo === undoAfterSetDrawings.canUndo &&
        undoStateBeforeSidecarUpdate.canRedo === undoAfterSetDrawings.canRedo,
    },
  };
}
