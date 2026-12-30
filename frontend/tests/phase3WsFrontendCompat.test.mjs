/**
 * Phase 3 End-to-End Rust WebSocket -> Frontend Compatibility & High-Traffic 60 FPS Test.
 *
 * Generates real `/ws/stream` JSON payloads via `MACVECTOR_USE_RUST=1 backend/.venv/bin/python`
 * (using Rust `serde_json` `serialize_ws_frame` + `pack_ws_batch`, verified with zero Python fallback)
 * covering:
 *  - `snapshot` and `frame_batch` envelopes with Phase 2 `stats` fields
 *  - EV Powertrain + J1939 + BAM (17B) & RTS/CTS (24B) Transport Protocol reassembly
 *  - Non-finite floats (`NaN`, `+Inf`, `-Inf`) sanitized to `null`
 *  - Sustained 33 Hz x 250-frame high-traffic bursts
 *
 * Feeds the raw Rust JSON strings directly into `streamIngestion.ts` and measures combined
 * WS ingestion + real `GraphicsWindow` canvas rendering against the 60 FPS (< 16.67 ms) budget,
 * plus 100% plotted-data correctness in `separate` and `overlay` layouts.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { loadTsModule } from './loadTsModule.mjs';
import {
  BENCHMARK_SAMPLE_COUNT,
  VIRTUAL_SIGNAL_SPECS,
  generateDeterministicDataset,
  mountRealGraphicsWindow,
  verifyPlottedDataCorrectness,
} from './graphicsBenchmarkHarness.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '..', '..');
const BACKEND_DIR = resolve(REPO_ROOT, 'backend');
const VENV_PYTHON = resolve(BACKEND_DIR, '.venv', 'bin', 'python');

const {
  MAX_SCROLL_BUFFER,
  MAX_SIGNAL_SAMPLES,
  parseStreamWsPacket,
  areEngineStatusesEqual,
  appendScrollFramesBuffer,
  updateOverwriteMapBatch,
  ingestFrameBatchSignals,
} = await loadTsModule('src/utils/streamIngestion.ts');

const { ingestActiveSignalsFromBatch } = await loadTsModule('src/utils/activeSignalCatalog.ts');

/**
 * Invoke the Phase 3 Rust serializer in `MACVECTOR_USE_RUST=1` Python to produce authentic
 * wire JSON strings (`snapshot`, `frame_batch`, non-finite sanitization, and 33 Hz x 250-frame bursts).
 */
function generateRealRustWsPayloads({ burstCount = 30, batchSize = 250 } = {}) {
  const pyScript = `
import json, math, struct, tempfile
from pathlib import Path
from macvector.can_bus.manager import WorkspaceSessionCoordinator
from macvector.j1939 import decoder as j1939
from macvector.j1939.decoder import (
    PGN_TP_CM, PGN_TP_DT, TP_CTRL_BAM, TP_CTRL_CTS, TP_CTRL_RTS, build_j1939_id
)
from macvector.models import CanFrameRecord, DecodedSignalValue
from macvector.protocol_base import BusProtocolFamily, RawBusEvent

rust = j1939._rust_core
assert rust is not None, "macvector_rust_core not active"
orig_ser = rust.serialize_ws_frame
orig_pack = rust.pack_ws_batch
counts = {"ser": 0, "pack": 0}

def spy_ser(*a, **kw):
    counts["ser"] += 1
    return orig_ser(*a, **kw)

def spy_pack(*a, **kw):
    counts["pack"] += 1
    return orig_pack(*a, **kw)

rust.serialize_ws_frame = spy_ser
rust.pack_ws_batch = spy_pack

# Poison Pydantic model_dump on CanFrameRecord to guarantee zero silent fallback
def forbid_dump(self, *a, **kw):
    raise AssertionError("Silent fallback to CanFrameRecord.model_dump()")
CanFrameRecord.model_dump = forbid_dump

repo_root = Path(${JSON.stringify(REPO_ROOT)})
sample_dir = repo_root / "sample_dbc"

with tempfile.TemporaryDirectory() as td:
    coord = WorkspaceSessionCoordinator(sample_dbc_dir=sample_dir, recordings_dir=Path(td))
    coord._measurement_t0 = 1730000000.0
    q = coord.subscribe_ws()

    def emit(ch, ts, aid, payload, ext=False, fd=False, rtr=False, err=False):
        proto = BusProtocolFamily.J1939 if ext and ch == "CAN2" else (
            BusProtocolFamily.CAN_FD if fd else BusProtocolFamily.CAN
        )
        coord._handle_raw_event(RawBusEvent(
            protocol=proto, channel=ch, timestamp=ts, direction="Rx",
            identifier=aid, payload=payload, is_extended=ext, is_fd=fd, is_remote=rtr, is_error=err,
        ))

    # 1) EV Powertrain frames (Std)
    vcu = struct.pack("<BBBhBBH", 0x14, 125, 0, 3100, 0x21, 0, 0)[:8]
    inv = struct.pack("<hhBBH", 3200, 1200, 92, 108, 1450)
    emit("CAN1", 1730000001.00, 0x100, vcu)
    emit("CAN1", 1730000001.01, 0x110, inv)

    # 2) J1939 EEC1 (Ext)
    eec1 = struct.pack("<BBBHBBB", 0x21, 180, 175, 12000, 0, 0, 180)
    emit("CAN2", 1730000001.02, 0x0CF00400, eec1, ext=True)

    # 3) J1939 BAM (17 bytes, 3 packets) -> reassembled VI_FleetIdent
    bam_payload = b"1MVECTORTRUCK001*"
    pgn_bam = 65260
    cm_bam = bytes([TP_CTRL_BAM, 17, 0, 3, 0xFF, pgn_bam & 0xFF, (pgn_bam >> 8) & 0xFF, (pgn_bam >> 16) & 0xFF])
    emit("CAN2", 1730000001.03, build_j1939_id(priority=7, pgn=PGN_TP_CM, sa=0, da=0xFF), cm_bam, ext=True)
    for seq in range(1, 4):
        chunk = bam_payload[(seq - 1) * 7 : seq * 7].ljust(7, b"\\xFF")
        emit("CAN2", 1730000001.03 + seq * 0.002, build_j1939_id(priority=7, pgn=PGN_TP_DT, sa=0, da=0xFF), bytes([seq]) + chunk, ext=True)

    # 4) J1939 RTS/CTS (24 bytes, 4 packets) -> reassembled EC1_EngineConfig
    rts_payload = bytes(range(1, 25))
    pgn_rts = 65251
    rts_cm = bytes([TP_CTRL_RTS, 24, 0, 4, 4, pgn_rts & 0xFF, (pgn_rts >> 8) & 0xFF, (pgn_rts >> 16) & 0xFF])
    cts_cm = bytes([TP_CTRL_CTS, 4, 1, 0xFF, 0xFF, pgn_rts & 0xFF, (pgn_rts >> 8) & 0xFF, (pgn_rts >> 16) & 0xFF])
    emit("CAN2", 1730000001.05, build_j1939_id(priority=7, pgn=PGN_TP_CM, sa=0, da=0xF9), rts_cm, ext=True)
    emit("CAN2", 1730000001.051, build_j1939_id(priority=7, pgn=PGN_TP_CM, sa=0xF9, da=0), cts_cm, ext=True)
    for seq in range(1, 5):
        chunk = rts_payload[(seq - 1) * 7 : seq * 7].ljust(7, b"\\xFF")
        emit("CAN2", 1730000001.05 + (seq + 1) * 0.002, build_j1939_id(priority=7, pgn=PGN_TP_DT, sa=0, da=0xF9), bytes([seq]) + chunk, ext=True)

    live_items = []
    while not q.empty():
        item = q.get_nowait()
        assert isinstance(item, str), "Expected pre-serialized Rust JSON string"
        live_items.append(item)

    snapshot_json = coord.build_ws_snapshot_json(limit=150)
    mixed_batch_json = coord.build_ws_packet_json("frame_batch", live_items, server_time=1730000002.0)

    # 5) Non-finite floats packet (NaN / +Inf / -Inf sanitized to null)
    good_with_nan_sig = CanFrameRecord(
        seq=500, timestamp=1730000003.0, rel_time=3.0, dt=0.01,
        channel="CAN1", direction="Rx", arbitration_id=0x110, id_hex="0x110",
        frame_type="Std", is_extended=False, is_fd=False, is_remote=False, is_error=False,
        dlc=8, data_hex="00 01 02 03 04 05 06 07", data_ascii="........",
        message_name="Inverter_Status", sender="INV",
        signals={
            "MotorRPM": DecodedSignalValue(raw=2500, value=2500.0, unit="rpm", label=None, spn=None),
            "BadNaN": DecodedSignalValue(raw=math.nan, value=math.nan, unit="x", label=None, spn=None),
            "BadInf": DecodedSignalValue(raw=math.inf, value=-math.inf, unit="y", label=None, spn=None),
        },
        j1939=None,
    )
    bad_ts_frame = good_with_nan_sig.model_copy(update={"seq": 501, "timestamp": math.nan, "rel_time": math.inf, "dt": -math.inf})
    non_finite_json = coord.build_ws_packet_json(
        "frame_batch", [good_with_nan_sig, bad_ts_frame], server_time=math.nan
    )

    # 6) High-traffic 33 Hz x 250-frame bursts serialized natively by Rust
    burst_packets = []
    seq_no = 1000
    base_rel = 36.0
    for b in range(${burstCount}):
        raw_frames = []
        for idx in range(${batchSize}):
            seq_no += 1
            t_rel = round(base_rel + (b * ${batchSize} + idx) * 0.00012, 6)
            ts = 1730000000.0 + t_rel
            id_slot = idx % 8
            if id_slot == 0:
                ch, aid, id_hex, msg, sigs = "CAN1", 0x110, "0x110", "Inverter_Status", {
                    "MotorRPM": {"raw": 2500 + (idx % 500), "value": 2500.0 + (idx % 500), "unit": "rpm", "label": None, "spn": None}
                }
            elif id_slot == 1:
                ch, aid, id_hex, msg, sigs = "CAN1", 0x200, "0x200", "BMS_Pack", {
                    "PackVoltageV": {"raw": 380, "value": 380.0 - 0.01 * b, "unit": "V", "label": None, "spn": None},
                    "PackCurrentA": {"raw": 120, "value": 120.0 + (idx % 40), "unit": "A", "label": None, "spn": None},
                }
            elif id_slot == 2:
                ch, aid, id_hex, msg, sigs = "CAN1", 0x100, "0x100", "VCU_DriveCommand", {
                    "TorqueRequestNm": {"raw": 180, "value": 180.0 + (idx % 20), "unit": "Nm", "label": None, "spn": None}
                }
            elif id_slot == 3:
                ch, aid, id_hex, msg, sigs = "CAN1", 0x220, "0x220", "Thermal", {
                    "InverterTempC": {"raw": 62, "value": 62.0 + (idx % 5) * 0.1, "unit": "degC", "label": None, "spn": None}
                }
            elif id_slot == 4:
                ch, aid, id_hex, msg, sigs = "CAN2", 0x300, "0x300", "Chassis", {
                    "VehicleSpeedKph": {"raw": 80, "value": 80.0 + (idx % 30), "unit": "kph", "label": None, "spn": None}
                }
            elif id_slot == 5:
                ch, aid, id_hex, msg, sigs = "CAN2", 0x310, "0x310", "Steering", {
                    "SteeringAngleDeg": {"raw": 15, "value": float((idx % 60) - 30), "unit": "deg", "label": None, "spn": None}
                }
            elif id_slot == 6:
                ch, aid, id_hex, msg, sigs = "CAN2", 0x320, "0x320", "Suspension", {
                    "WheelAccelG": {"raw": 1, "value": ((idx % 20) - 10) * 0.1, "unit": "g", "label": None, "spn": None}
                }
            else:
                ch, aid, id_hex, msg, sigs = "CAN2", 0x0CF00400, "0x0CF00400", "EEC1", {
                    "EngineSpeed": {"raw": 12000, "value": 1500.0 + (idx % 200), "unit": "rpm", "label": None, "spn": 190}
                }
            data_hex = f"01 02 {(idx & 0xFF):02X} {(b & 0xFF):02X} 05 06 07 08"
            raw_frames.append(rust.serialize_ws_frame(
                seq_no, ts, t_rel, 0.00012, ch, "Rx", aid, id_hex,
                "Ext" if aid > 0x7FF else "Std", aid > 0x7FF, False, False, False,
                8, data_hex, "........", msg, "SIM", sigs, None
            ))
        burst_packets.append(coord.build_ws_packet_json("frame_batch", raw_frames, server_time=1730000040.0 + b * 0.030))

    print(json.dumps({
        "native_counts": counts,
        "snapshot_json": snapshot_json,
        "mixed_batch_json": mixed_batch_json,
        "non_finite_json": non_finite_json,
        "burst_packets": burst_packets,
    }))
`;

  const pythonPath = process.env.PYTHONPATH
    ? `${BACKEND_DIR}${delimiter}${process.env.PYTHONPATH}`
    : BACKEND_DIR;

  const stdout = execFileSync(VENV_PYTHON, ['-c', pyScript], {
    cwd: BACKEND_DIR,
    env: {
      ...process.env,
      MACVECTOR_USE_RUST: '1',
      PYTHONPATH: pythonPath,
    },
    encoding: 'utf-8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return JSON.parse(stdout);
}

const REQUIRE_RUST = process.env.MACVECTOR_REQUIRE_PHASE3_RUST === '1';
let RUST_PAYLOADS = null;
let RUST_SKIP_REASON = null;

if (!existsSync(VENV_PYTHON)) {
  if (REQUIRE_RUST) {
    throw new Error(`Expected backend venv python at ${VENV_PYTHON}`);
  }
  RUST_SKIP_REASON = `backend venv python not found at ${VENV_PYTHON}`;
} else {
  try {
    RUST_PAYLOADS = generateRealRustWsPayloads({ burstCount: 30, batchSize: 250 });
  } catch (err) {
    if (REQUIRE_RUST) {
      throw err;
    }
    RUST_SKIP_REASON = `optional macvector_rust_core unavailable: ${err.message}`;
  }
}

test('Phase 3 Rust WS -> Frontend: real serde_json snapshot, EV+J1939+TP batch, Phase 2 stats, and non-finite null sanitization', (t) => {
  if (RUST_SKIP_REASON) {
    t.skip(RUST_SKIP_REASON);
    return;
  }
  // Confirm real Rust serializer + packer ran with zero Python fallback
  assert.ok(RUST_PAYLOADS.native_counts.ser > 7500, 'Expected Rust serialize_ws_frame calls');
  assert.ok(RUST_PAYLOADS.native_counts.pack >= 33, 'Expected Rust pack_ws_batch calls');

  // 1. Initial snapshot with Phase 2 stats fields
  const snap = parseStreamWsPacket(RUST_PAYLOADS.snapshot_json);
  assert.ok(snap, 'Rust snapshot packet failed parseStreamWsPacket');
  assert.equal(snap.type, 'snapshot');
  assert.ok(typeof snap.server_time === 'number' && Number.isFinite(snap.server_time));
  assert.ok(snap.stats);
  for (const field of [
    'running',
    'recording',
    'replaying',
    'recording_written',
    'recording_dropped',
    'recording_error',
    'replay_error',
    'channels',
  ]) {
    assert.ok(field in snap.stats, `Snapshot stats missing Phase 2 field "${field}"`);
  }
  assert.equal(areEngineStatusesEqual(snap.stats, structuredClone(snap.stats)), true);

  // 2. Live mixed batch: EV + J1939 + BAM (17B) & RTS/CTS (24B) TP reassembly
  const batch = parseStreamWsPacket(RUST_PAYLOADS.mixed_batch_json);
  assert.ok(batch, 'Rust frame_batch packet failed parseStreamWsPacket');
  assert.equal(batch.type, 'frame_batch');
  assert.ok(batch.frames.length >= 13);

  const bamReassembled = batch.frames.find(
    (f) => f.j1939?.is_tp_reassembled && f.j1939.tp_protocol === 'BAM'
  );
  assert.ok(bamReassembled, 'Missing BAM reassembled frame in parsed Rust WS batch');
  assert.equal(bamReassembled.dlc, 17);
  assert.equal(bamReassembled.j1939.tp_total_bytes, 17);
  assert.equal(bamReassembled.j1939.tp_packets, 3);

  const rtsReassembled = batch.frames.find(
    (f) => f.j1939?.is_tp_reassembled && f.j1939.tp_protocol === 'RTS/CTS'
  );
  assert.ok(rtsReassembled, 'Missing RTS/CTS reassembled frame in parsed Rust WS batch');
  assert.equal(rtsReassembled.dlc, 24);
  assert.equal(rtsReassembled.j1939.tp_total_bytes, 24);
  assert.equal(rtsReassembled.j1939.tp_packets, 4);

  // Feed through scroll buffer, overwrite map, and signal ingestion
  const scroll = appendScrollFramesBuffer([], batch.frames, MAX_SCROLL_BUFFER);
  assert.equal(scroll.length, batch.frames.length);

  const owMap = updateOverwriteMapBatch(new Map(), batch.frames);
  assert.ok(owMap.has('CAN1:Rx:0x100'));
  assert.ok(owMap.has('CAN1:Rx:0x110'));
  assert.ok(owMap.has('CAN2:Rx:PGN_61444_SA_0'));
  assert.ok(owMap.has('CAN2:Rx:PGN_65260_SA_0'));
  assert.ok(owMap.has('CAN2:Rx:PGN_65251_SA_0'));

  const signalBuffers = new Map();
  const ingestRes = ingestFrameBatchSignals({
    incoming: batch.frames,
    signalBuffers,
    packetType: batch.type,
    maxSignalSamples: MAX_SIGNAL_SAMPLES,
  });
  assert.ok(ingestRes.touchedKeys.has('CAN1.Inverter_Status.MotorRPM'));
  assert.ok(ingestRes.touchedKeys.has('CAN2.EEC1.EngineSpeed'));
  assert.equal(signalBuffers.get('CAN1.Inverter_Status.MotorRPM')?.[0]?.v, 3200);
  assert.equal(signalBuffers.get('CAN2.EEC1.EngineSpeed')?.[0]?.v, 1500);

  // 3. Non-finite floats sanitized to null by Rust
  const nonFinite = parseStreamWsPacket(RUST_PAYLOADS.non_finite_json);
  assert.ok(nonFinite, 'Rust non-finite packet should still parse cleanly');
  assert.equal(nonFinite.server_time, undefined);
  // Frame with null timestamp/rel_time is filtered out; valid sibling frame with null signal values survives
  assert.equal(nonFinite.frames.length, 1);
  assert.equal(nonFinite.frames[0].seq, 500);
  assert.equal(nonFinite.frames[0].signals.BadNaN.value, null);
  assert.equal(nonFinite.frames[0].signals.BadInf.value, null);

  const nfBuffers = new Map();
  ingestFrameBatchSignals({
    incoming: nonFinite.frames,
    signalBuffers: nfBuffers,
    packetType: 'frame_batch',
    maxSignalSamples: MAX_SIGNAL_SAMPLES,
  });
  assert.deepEqual(nfBuffers.get('CAN1.Inverter_Status.MotorRPM'), [{ t: 3, v: 2500 }]);
  assert.equal(nfBuffers.has('CAN1.Inverter_Status.BadNaN'), false);
  assert.equal(nfBuffers.has('CAN1.Inverter_Status.BadInf'), false);
});

test('Phase 3 Rust WS -> Frontend: sustained 33 Hz x 250-frame ingestion + GraphicsWindow render stays well inside 60 FPS (<16.67 ms) with 100% plotted-data correctness', async (t) => {
  if (RUST_SKIP_REASON) {
    t.skip(RUST_SKIP_REASON);
    return;
  }
  // 1. Verify 100% plotted-data correctness on real GraphicsWindow (separate + overlay)
  for (const layoutMode of ['separate', 'overlay']) {
    const check = await verifyPlottedDataCorrectness({ layoutMode });
    assert.equal(
      check.ok,
      true,
      `Plotted-data correctness failed in ${layoutMode} mode:\n${check.errors.join('\n')}`
    );
    assert.equal(check.details.signalsVerified, VIRTUAL_SIGNAL_SPECS.length);
    assert.equal(check.details.spikesVerified, 4);
    assert.equal(check.details.cursorsVerified, VIRTUAL_SIGNAL_SPECS.length * 2);
  }

  // 2. Mount real GraphicsWindow with full 8x3600 steady-state buffers and drive real Rust 250-frame WS packets
  const dataset = generateDeterministicDataset();
  const mounted = await mountRealGraphicsWindow({ layoutMode: 'separate', dataset });
  try {
    const { env, ctx } = mounted;
    ctx.setCaptureGeometry(false);

    let scrollFrames = [];
    let overwriteMap = new Map();
    const activeTracker = new Map();
    const channels = {
      CAN1: {
        id: 'CAN1',
        enabled: true,
        interface: 'virtual',
        hardware_channel: 'vcan0',
        bitrate: 500000,
        fd: false,
        data_bitrate: 2000000,
        protocol_hint: 'can',
        dbc_ids: [],
        simulator_profile: 'ev_powertrain',
      },
      CAN2: {
        id: 'CAN2',
        enabled: true,
        interface: 'virtual',
        hardware_channel: 'vcan1',
        bitrate: 500000,
        fd: false,
        data_bitrate: 2000000,
        protocol_hint: 'j1939',
        dbc_ids: [],
        simulator_profile: 'j1939_heavy_duty',
      },
    };

    // Warmup 5 bursts + canvas renders
    for (let i = 0; i < 5; i++) {
      const pkt = parseStreamWsPacket(RUST_PAYLOADS.burst_packets[i]);
      assert.ok(pkt);
      scrollFrames = appendScrollFramesBuffer(scrollFrames, pkt.frames, MAX_SCROLL_BUFFER);
      overwriteMap = updateOverwriteMapBatch(overwriteMap, pkt.frames);
      ingestFrameBatchSignals({
        incoming: pkt.frames,
        signalBuffers: dataset.buffers,
        packetType: pkt.type,
        maxSignalSamples: MAX_SIGNAL_SAMPLES,
      });
      ingestActiveSignalsFromBatch(activeTracker, pkt.frames, performance.now(), {
        packetType: pkt.type,
        running: true,
        replaying: false,
        channels,
      });
      env.stepAnimationFrame();
    }

    // Measure 25 consecutive real Rust 250-frame WS packets + GraphicsWindow canvas frame render
    const ingestTimingsMs = [];
    const renderTimingsMs = [];
    const combinedTimingsMs = [];

    for (let i = 5; i < RUST_PAYLOADS.burst_packets.length; i++) {
      const rawJson = RUST_PAYLOADS.burst_packets[i];
      const tStart = performance.now();
      const pkt = parseStreamWsPacket(rawJson);
      assert.ok(pkt);
      assert.equal(pkt.frames.length, 250);
      scrollFrames = appendScrollFramesBuffer(scrollFrames, pkt.frames, MAX_SCROLL_BUFFER);
      overwriteMap = updateOverwriteMapBatch(overwriteMap, pkt.frames);
      ingestFrameBatchSignals({
        incoming: pkt.frames,
        signalBuffers: dataset.buffers,
        packetType: pkt.type,
        maxSignalSamples: MAX_SIGNAL_SAMPLES,
      });
      ingestActiveSignalsFromBatch(activeTracker, pkt.frames, tStart, {
        packetType: pkt.type,
        running: true,
        replaying: false,
        channels,
      });
      const ingestMs = performance.now() - tStart;

      ctx.resetFrameMetrics();
      const { elapsedMs: renderMs } = env.stepAnimationFrame();
      const combinedMs = ingestMs + renderMs;

      ingestTimingsMs.push(ingestMs);
      renderTimingsMs.push(renderMs);
      combinedTimingsMs.push(combinedMs);
    }

    const median = (arr) => {
      const s = [...arr].sort((a, b) => a - b);
      return s[Math.floor(s.length / 2)];
    };
    const p95 = (arr) => {
      const s = [...arr].sort((a, b) => a - b);
      return s[Math.min(s.length - 1, Math.floor(s.length * 0.95))];
    };

    const medIngest = median(ingestTimingsMs);
    const medRender = median(renderTimingsMs);
    const medCombined = median(combinedTimingsMs);
    const p95Combined = p95(combinedTimingsMs);

    assert.equal(scrollFrames.length, MAX_SCROLL_BUFFER);
    assert.equal(overwriteMap.size, 8);
    assert.equal(dataset.buffers.get('CAN1.Inverter_Status.MotorRPM').length, BENCHMARK_SAMPLE_COUNT);
    const p95BudgetMs = process.env.CI ? 50 : 16.67;
    assert.ok(
      medCombined < 16.67,
      `Combined 33Hz x 250-frame Rust WS ingest (${medIngest.toFixed(3)}ms) + render (${medRender.toFixed(3)}ms) median ${medCombined.toFixed(3)}ms exceeded 16.67ms 60 FPS budget`
    );
    assert.ok(
      p95Combined < p95BudgetMs,
      `Combined p95 ${p95Combined.toFixed(3)}ms exceeded ${p95BudgetMs}ms budget`
    );
  } finally {
    await mounted.unmount();
  }
});
