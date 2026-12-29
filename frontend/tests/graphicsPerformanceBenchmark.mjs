import { runFullGraphicsBaselineSuite } from './graphicsBenchmarkHarness.mjs';

const args = new Set(process.argv.slice(2));
const jsonMode = args.has('--json');
const quickMode = args.has('--quick');

const result = await runFullGraphicsBaselineSuite({
  warmupFrames: quickMode ? 5 : 15,
  measuredFrames: quickMode ? 40 : 120,
  rounds: quickMode ? 2 : 3,
});

if (jsonMode) {
  console.log(JSON.stringify(result, null, 2));
} else {
  console.log('=== MacVector Graphics Performance Baseline (v1.0) ===');
  console.log(
    `Environment: Node ${result.nodeVersion} (${result.platform}) | Viewport: ${result.inputs.viewport.width}x${result.inputs.viewport.height}`
  );
  console.log(
    `Inputs: ${result.inputs.signalCount} deterministic virtual signals x ${result.inputs.samplesPerSignal} samples (${result.inputs.totalBufferedSamples} total) @ ${result.inputs.sampleRateHz} Hz, ${result.inputs.windowSec}s window`
  );
  console.log('');

  console.log('--- Plotted-Data Correctness ---');
  for (const [mode, check] of Object.entries(result.correctness)) {
    const status = check.ok ? 'PASS' : 'FAIL';
    console.log(
      `  [${status}] ${mode}: signals=${check.details.signalsVerified}/${result.inputs.signalCount}, spikes=${check.details.spikesVerified}/4, cursors=${check.details.cursorsVerified}/${result.inputs.signalCount * 2}, polylines=${check.details.polylinesCaptured}, canvas=${check.details.canvasWidth}x${check.details.canvasHeight}`
    );
    if (!check.ok) {
      for (const err of check.errors) {
        console.log(`    ERROR: ${err}`);
      }
    }
  }
  console.log('');

  console.log('--- Repeatable Performance Metrics ---');
  for (const s of result.scenarios) {
    const ft = s.frameTiming;
    const ops = s.drawOpsPerFrame;
    console.log(`  Scenario: ${s.name} (${s.rounds} rounds x ${s.measuredFrames} frames)`);
    console.log(
      `    Frame time: median=${ft.medianMs} ms, p95=${ft.p95Ms} ms, mean=${ft.meanMs} ms, min=${ft.minMs} ms, max=${ft.maxMs} ms (round medians: [${s.roundMedianFrameMs.join(', ')}] ms)`
    );
    console.log(
      `    Canvas ops/frame: total=${ops.total}, lineTo=${ops.lineTo}, moveTo=${ops.moveTo}, stroke=${ops.stroke}, arc=${ops.arc}, fillText=${ops.fillText}, measureText=${ops.measureText}, fillRect=${ops.fillRect}`
    );
    if (s.readoutUpdateTiming) {
      const rt = s.readoutUpdateTiming;
      console.log(
        `    5Hz React readout/watch update: median=${rt.medianMs} ms, p95=${rt.p95Ms} ms, mean=${rt.meanMs} ms (${rt.count} ticks)`
      );
    }
  }
}

const allCorrect = Object.values(result.correctness).every((c) => c.ok);
if (!allCorrect) {
  process.exitCode = 1;
}
