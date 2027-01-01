"""FastAPI REST + Real-Time Batched WebSocket Engine for MacVector."""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
import errno
import math
import os
from pathlib import Path
import sys
import time
from typing import Any

from fastapi import FastAPI, File, Form, HTTPException, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, PlainTextResponse, Response
from fastapi.staticfiles import StaticFiles

from .guard import TOKEN_ENV, TOKEN_HEADER, LocalApiGuard, env_list
from ..automation.runner import validate_script
from ..can_bus.hardware import discover_hardware_interfaces
from ..can_bus.hardware_scan import HardwareScanner
from ..can_bus.manager import WorkspaceSessionCoordinator
from ..can_bus.pcan_driver import DriverBusyError
from ..can_bus.tx_confirmation import TxConfirmationError
from ..ets2 import Ets2TelemetryReceiver, create_ets2_router
from ..logging_io.recorder import RecordingExistsError
from ..logging_io.review import (
    get_review_frame_window,
    get_review_signal_series,
    open_recording_review,
)
from ..project import Project
from ..vss import (
    J1939_EEC1_PGN,
    J1939_ENGINE_SPEED_SIGNAL,
    J1939_ENGINE_SPEED_SPN,
    VSS_ENGINE_SPEED_PATH,
    DbcToVssMapper,
    DbcVssMapping,
    J1939EngineSpeedMapper,
    MappedVssSample,
    MappingIssue,
    MappingResult,
    VssMappingError,
    VssModel,
    VssModelError,
    check_unit_compatibility,
    is_supported_vss_node,
    load_default_sample_vss,
    load_vss_dict,
    load_vss_json,
    suggest_mappings_from_dbc_engine,
)
from ..vss.j1939 import J1939_EEC1_SPN190_MIN_BYTES
from ..models import (
    ChannelConfig,
    DbcTextUploadRequest,
    DecodedSignalValue,
    FeatureAvailability,
    J1939DiagnosticsRequest,
    LoggingCompareRequest,
    LoggingPdfReportRequest,
    LoggingStartRequest,
    LoggingTriggerConfig,
    PlatformCapabilities,
    RecordingReviewFramesRequest,
    RecordingReviewOpenRequest,
    RecordingReviewSignalsRequest,
    ReplayStartRequest,
    SampleDbcLoadRequest,
    ScriptRunRequest,
    ScriptSaveRequest,
    ScriptValidateRequest,
    SignalUpdatePayload,
    TrafficAnalysisRequest,
    TransmitRequest,
    TransmitPayload,
    TxMessageDraft,
    TxMessageStartRequest,
    UdsLogInspectRequest,
)


MAX_LOG_UPLOAD_BYTES = 2 * 1024**3


def get_platform_capabilities(platform_name: str | None = None) -> PlatformCapabilities:
    """Describe host platform and OS-gated feature availability for the UI."""
    raw = sys.platform if platform_name is None else platform_name
    if raw == "darwin":
        return PlatformCapabilities(
            platform="macos",
            scripts=FeatureAvailability(available=True, reason=None),
            ets2=FeatureAvailability(available=True, reason=None),
        )
    if raw == "win32":
        return PlatformCapabilities(
            platform="windows",
            scripts=FeatureAvailability(
                available=False,
                reason="Automation scripts are available on macOS only until a Windows sandbox is added.",
            ),
            ets2=FeatureAvailability(
                available=False,
                reason="ETS2 telemetry is available on macOS only in this release; the Windows receiver and game plugin are not available yet.",
            ),
        )
    return PlatformCapabilities(
        platform="linux",
        scripts=FeatureAvailability(
            available=False,
            reason="Automation scripts are available on macOS only until a Linux sandbox is added.",
        ),
        ets2=FeatureAvailability(
            available=False,
            reason="ETS2 telemetry is available on macOS only in this release; the game plugin has not been built or tested on Linux yet.",
        ),
    )


def _recording_error(exc: ValueError | OSError) -> HTTPException:
    if isinstance(exc, RecordingExistsError):
        return HTTPException(status_code=409, detail=str(exc))
    if isinstance(exc, ValueError):
        return HTTPException(status_code=400, detail=str(exc))
    winerror = getattr(exc, "winerror", None)
    is_bad_name = exc.errno == errno.ENAMETOOLONG or winerror in (123, 206)
    status = 400 if is_bad_name else 500
    return HTTPException(
        status_code=status, detail=f"Could not write the recording: {exc.strerror or exc}"
    )


def _tx_message_error(exc: Exception) -> HTTPException:
    status = 404 if isinstance(exc, KeyError) else 409 if isinstance(exc, RuntimeError) else 400
    return HTTPException(status_code=status, detail=str(exc))


def _revalidate_vss_mappings(
    vss_model: VssModel,
    mappings: list[DbcVssMapping],
) -> list[DbcVssMapping]:
    """Keep only mappings that remain valid and unit/type-compatible on ``vss_model``."""
    if vss_model.is_empty or not mappings:
        return []
    mapper = DbcToVssMapper(vss_model)
    for mapping in mappings:
        node = vss_model.get_node(mapping.vss_path)
        if node is None or not is_supported_vss_node(node):
            continue
        if mapping.source_unit is not None and (
            check_unit_compatibility(mapping.source_unit, node.unit) == "incompatible"
        ):
            continue
        try:
            mapper.register(mapping)
        except VssMappingError:
            continue
    return mapper.list_mappings()


def _normalize_eval_signals(
    signals: dict[str, Any],
) -> dict[str, DecodedSignalValue | Any]:
    normalized: dict[str, DecodedSignalValue | Any] = {}
    for name, entry in signals.items():
        if isinstance(entry, DecodedSignalValue):
            normalized[name] = entry
        elif isinstance(entry, dict) and "value" in entry:
            val = entry["value"]
            label = entry.get("label") if isinstance(entry.get("label"), str) else None
            if val is None:
                # A label is metadata, never a replacement measurement.
                normalized[name] = None
            elif isinstance(val, bool) or not isinstance(val, (int, float, str)):
                normalized[name] = val
            else:
                raw_val = entry.get("raw", val)
                if isinstance(raw_val, bool) or not isinstance(raw_val, (int, float, str)):
                    raw_val = val
                normalized[name] = DecodedSignalValue(
                    raw=raw_val,
                    value=val,
                    unit=entry.get("unit") if isinstance(entry.get("unit"), str) else "",
                    label=label,
                    spn=(
                        entry.get("spn")
                        if isinstance(entry.get("spn"), int) and not isinstance(entry.get("spn"), bool)
                        else None
                    ),
                )
        else:
            normalized[name] = entry
    return normalized


def _is_j1939_engine_speed_mapping(
    mapping: DbcVssMapping,
    signals: dict[str, DecodedSignalValue | int | float | str | None],
    pgn: int | None,
) -> bool:
    if mapping.vss_path != VSS_ENGINE_SPEED_PATH:
        return False
    if mapping.scale != 1.0 or mapping.offset != 0.0:
        return False
    if mapping.dbc_message == "EEC1" and mapping.dbc_signal == J1939_ENGINE_SPEED_SIGNAL:
        return True
    if pgn == J1939_EEC1_PGN:
        entry = signals.get(mapping.dbc_signal)
        if isinstance(entry, DecodedSignalValue) and entry.spn == J1939_ENGINE_SPEED_SPN:
            return True
    return False


def _evaluate_registered_vss_mappings(
    vss_model: VssModel,
    mappings: list[DbcVssMapping],
    dbc_message: str,
    signals: dict[str, Any],
    *,
    timestamp: float | None = None,
    pgn: int | None = None,
    raw_payload_len: int | None = None,
) -> MappingResult:
    """Evaluate registered mappings, routing J1939 EEC1 SPN 190 through #1206 J1939EngineSpeedMapper."""
    if vss_model.is_empty or not mappings:
        return MappingResult()

    normalized_signals = _normalize_eval_signals(signals)
    matching = [m for m in mappings if m.dbc_message == dbc_message]
    if not matching:
        return MappingResult()

    j1939_mappings: list[DbcVssMapping] = []
    generic_mappings: list[DbcVssMapping] = []
    for mapping in matching:
        if _is_j1939_engine_speed_mapping(mapping, normalized_signals, pgn):
            j1939_mappings.append(mapping)
        else:
            generic_mappings.append(mapping)

    samples: list[MappedVssSample] = []
    issues: list[MappingIssue] = []

    for mapping in j1939_mappings:
        try:
            j1939_mapper = J1939EngineSpeedMapper(
                vss_model,
                vss_path=mapping.vss_path,
                signal_name=mapping.dbc_signal,
            )
        except VssMappingError:
            generic_mappings.append(mapping)
            continue

        effective_signals = (
            None
            if (raw_payload_len is not None and raw_payload_len < J1939_EEC1_SPN190_MIN_BYTES)
            else normalized_signals
        )
        res = j1939_mapper.map_decoded_signals(
            effective_signals,
            message_name=dbc_message,
            pgn=pgn,
            source_unit=mapping.source_unit,
            timestamp=timestamp,
            strict=False,
        )
        samples.extend(res.samples)
        issues.extend(res.issues)

    if generic_mappings:
        generic_mapper = DbcToVssMapper(vss_model, generic_mappings)
        generic_res = generic_mapper.map_decoded_signals(
            dbc_message,
            normalized_signals,
            timestamp=timestamp,
            strict=False,
        )
        samples.extend(generic_res.samples)
        issues.extend(generic_res.issues)

    return MappingResult(samples=samples, issues=issues)


def _resolve_default_paths() -> tuple[Path, Path, Path, Path | None]:
    repo_root = Path(__file__).resolve().parents[3]
    env_sample = os.environ.get("MACVECTOR_SAMPLE_DBC_DIR")
    env_rec = os.environ.get("MACVECTOR_RECORDINGS_DIR")
    env_scripts = os.environ.get("MACVECTOR_SCRIPTS_DIR")
    env_static = os.environ.get("MACVECTOR_STATIC_DIR")

    sample_dir = Path(env_sample) if env_sample else (repo_root / "sample_dbc")
    rec_dir = Path(env_rec) if env_rec else (repo_root / "recordings")
    scripts_dir = Path(env_scripts) if env_scripts else (rec_dir.parent / "automation_scripts")
    static_dir = Path(env_static) if env_static else (repo_root / "frontend" / "dist")
    return sample_dir, rec_dir, scripts_dir, (static_dir if static_dir.exists() else None)


def create_app(
    sample_dbc_dir: Path | None = None,
    recordings_dir: Path | None = None,
    static_dir: Path | None = None,
    auto_start_measurement: bool = False,
    scripts_dir: Path | None = None,
    ets2_socket_dir: Path | None = None,
    allowed_hosts: tuple[str, ...] | None = None,
) -> FastAPI:
    def_sample, def_rec, def_scripts, def_static = _resolve_default_paths()
    resolved_rec = recordings_dir or def_rec
    resolved_scripts = (
        scripts_dir
        if scripts_dir is not None
        else (resolved_rec.parent / "automation_scripts" if recordings_dir is not None else def_scripts)
    )
    coordinator = WorkspaceSessionCoordinator(
        sample_dbc_dir=sample_dbc_dir or def_sample,
        recordings_dir=resolved_rec,
        scripts_dir=resolved_scripts,
    )
    ets2_receiver = Ets2TelemetryReceiver(socket_dir=ets2_socket_dir)
    resolved_static = static_dir if static_dir is not None else def_static
    started_at = time.time()

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        if auto_start_measurement or os.environ.get("MACVECTOR_AUTOSTART") == "1":
            await coordinator.start_measurement()
        try:
            yield
        finally:
            ets2_receiver.stop()
            await coordinator.replayer.stop()
            coordinator.logger.stop()
            await coordinator.stop_measurement()

    app = FastAPI(
        title="MacVector Automotive CAN & SAE J1939 Engine",
        version="1.0.0",
        lifespan=lifespan,
    )
    app.state.coordinator = coordinator
    hardware_scanner = HardwareScanner(lambda: discover_hardware_interfaces())

    def release_driver_waits() -> None:
        """Called when the engine quits, before the server waits for its open requests."""
        hardware_scanner.release()
        coordinator.cancel_start()

    app.state.release_driver_waits = release_driver_waits
    app.state.vss_model = VssModel.empty()
    app.state.vss_mappings: list[DbcVssMapping] = []

    allowed_origins = env_list("MACVECTOR_ALLOWED_ORIGINS")
    if allowed_origins:
        app.add_middleware(
            CORSMiddleware,
            allow_origins=list(allowed_origins),
            allow_methods=["*"],
            allow_headers=["Content-Type", TOKEN_HEADER.decode()],
        )
    # Added last, so it runs before CORS and every route.
    app.add_middleware(
        LocalApiGuard,
        token=os.environ.get(TOKEN_ENV),
        allowed_hosts=env_list("MACVECTOR_ALLOWED_HOSTS") if allowed_hosts is None else allowed_hosts,
        allowed_origins=allowed_origins,
    )

    @app.get("/api/health")
    async def health() -> dict[str, Any]:
        return {
            "status": "ok",
            "uptime_s": round(time.time() - started_at, 2),
            "platform_capabilities": get_platform_capabilities().model_dump(),
            **coordinator.get_status_snapshot(),
        }

    @app.get("/api/hardware/interfaces")
    async def list_hardware_interfaces() -> list[dict[str, Any]]:
        try:
            return [item.model_dump() for item in await hardware_scanner.scan()]
        except DriverBusyError as exc:
            raise HTTPException(status_code=503, detail=f"Hardware scan: {exc}") from exc

    @app.get("/api/project")
    async def export_project() -> Project:
        try:
            return coordinator.export_project()
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.post("/api/project")
    async def load_project(project: Project) -> dict[str, Any]:
        try:
            coordinator.load_project(project)
        except (ValueError, RuntimeError) as exc:
            raise HTTPException(status_code=409 if isinstance(exc, RuntimeError) else 400, detail=str(exc)) from exc
        return {
            "configs": {k: v.model_dump() for k, v in coordinator.channels.items()},
            "status": coordinator.get_status_snapshot(),
            "databases": coordinator.dbc_engine.list_databases(),
            "details": {db.dbc_id: coordinator.dbc_engine.serialize_database_detail(db.dbc_id)
                        for db in project.databases},
        }

    @app.get("/api/channels")
    async def get_channels() -> dict[str, Any]:
        return {
            "configs": {k: v.model_dump() for k, v in coordinator.channels.items()},
            "status": coordinator.get_status_snapshot(),
        }

    @app.get("/api/statistics")
    async def get_statistics() -> dict[str, Any]:
        return coordinator.get_statistics_snapshot()

    @app.post("/api/channels")
    async def upsert_channel(cfg: ChannelConfig) -> dict[str, Any]:
        was_running = coordinator.running or coordinator.starting
        try:
            coordinator.upsert_channel(cfg)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        if was_running:
            await coordinator.stop_measurement()
            await coordinator.start_measurement()
        return {
            "config": cfg.model_dump(),
            "status": coordinator.get_status_snapshot(),
        }

    @app.post("/api/channels/{channel_id}/reconnect")
    async def reconnect_channel(channel_id: str) -> dict[str, Any]:
        try:
            return await coordinator.reconnect_channel(channel_id)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except RuntimeError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.post("/api/measurement/start")
    async def start_measurement() -> dict[str, Any]:
        return await coordinator.start_measurement()

    @app.post("/api/measurement/stop")
    async def stop_measurement() -> dict[str, Any]:
        return await coordinator.stop_measurement()

    @app.get("/api/frames/recent")
    async def get_recent_frames(limit: int = 300) -> list[dict[str, Any]]:
        return [f.model_dump() for f in coordinator.get_recent_frames(limit=min(limit, 2000))]

    # ---------------- CANdb++ DBC Endpoints ----------------

    @app.get("/api/dbc")
    async def list_dbcs() -> list[dict[str, Any]]:
        return coordinator.dbc_engine.list_databases()

    @app.post("/api/dbc/upload")
    async def upload_dbc_file(
        file: UploadFile = File(...),
        bind_channel: str | None = Form(default=None),
    ) -> dict[str, Any]:
        raw = await file.read()
        content = raw.decode("utf-8", errors="replace")
        try:
            loaded = coordinator.dbc_engine.load_dbc_string(
                content=content,
                filename=file.filename or "uploaded.dbc",
            )
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"Failed to parse DBC: {exc}") from exc

        if bind_channel and bind_channel in coordinator.channels:
            ch = coordinator.channels[bind_channel]
            if loaded.dbc_id not in ch.dbc_ids:
                ch.dbc_ids.append(loaded.dbc_id)
        return coordinator.dbc_engine.serialize_database_detail(loaded.dbc_id)

    @app.post("/api/dbc/upload-text")
    async def upload_dbc_text(req: DbcTextUploadRequest) -> dict[str, Any]:
        try:
            loaded = coordinator.dbc_engine.load_dbc_string(
                content=req.content,
                filename=req.filename,
            )
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"Failed to parse DBC: {exc}") from exc

        if req.bind_channel and req.bind_channel in coordinator.channels:
            ch = coordinator.channels[req.bind_channel]
            if loaded.dbc_id not in ch.dbc_ids:
                ch.dbc_ids.append(loaded.dbc_id)
        return coordinator.dbc_engine.serialize_database_detail(loaded.dbc_id)

    @app.post("/api/dbc/load-sample")
    async def load_sample_dbc(req: SampleDbcLoadRequest) -> dict[str, Any]:
        fname = f"{req.sample_name}.dbc"
        fpath = coordinator.sample_dbc_dir / fname
        if not fpath.exists():
            raise HTTPException(status_code=404, detail=f"Sample DBC {fname} not found")
        dbc_id = f"dbc_{req.sample_name}"
        loaded = coordinator.dbc_engine.load_dbc_file(fpath, dbc_id=dbc_id)
        if req.bind_channel and req.bind_channel in coordinator.channels:
            ch = coordinator.channels[req.bind_channel]
            if loaded.dbc_id not in ch.dbc_ids:
                ch.dbc_ids.append(loaded.dbc_id)
        return coordinator.dbc_engine.serialize_database_detail(loaded.dbc_id)

    @app.get("/api/dbc/{dbc_id}")
    async def get_dbc_detail(dbc_id: str) -> dict[str, Any]:
        try:
            return coordinator.dbc_engine.serialize_database_detail(dbc_id)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc

    @app.delete("/api/dbc/{dbc_id}")
    async def delete_dbc(dbc_id: str) -> dict[str, Any]:
        removed = coordinator.remove_dbc(dbc_id)
        if not removed:
            raise HTTPException(status_code=404, detail=f"DBC '{dbc_id}' not found")
        return {
            "status": "deleted",
            "dbc_id": dbc_id,
            "channels": [c.model_dump() for c in coordinator.channels.values()],
        }

    @app.put("/api/dbc/{dbc_id}/messages/{frame_id}/signals/{signal_name}")
    async def update_dbc_signal(
        dbc_id: str,
        frame_id: int,
        signal_name: str,
        payload: SignalUpdatePayload,
    ) -> dict[str, Any]:
        try:
            return coordinator.dbc_engine.upsert_signal(
                dbc_id=dbc_id,
                frame_id=frame_id,
                existing_signal_name=signal_name,
                payload=payload,
            )
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.post("/api/dbc/{dbc_id}/messages/{frame_id}/signals")
    async def create_dbc_signal(
        dbc_id: str,
        frame_id: int,
        payload: SignalUpdatePayload,
    ) -> dict[str, Any]:
        try:
            return coordinator.dbc_engine.upsert_signal(
                dbc_id=dbc_id,
                frame_id=frame_id,
                existing_signal_name=None,
                payload=payload,
            )
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.get("/api/dbc/{dbc_id}/messages/{frame_id}/discover")
    async def discover_dbc_signals(
        dbc_id: str,
        frame_id: int,
        channel: str,
        max_samples: int = 256,
    ) -> dict[str, Any]:
        try:
            return coordinator.discover_dbc_signals(
                dbc_id=dbc_id,
                frame_id=frame_id,
                channel=channel,
                max_samples=max_samples,
            )
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.get("/api/dbc/{dbc_id}/export")
    async def export_dbc(dbc_id: str) -> PlainTextResponse:
        loaded = coordinator.dbc_engine.get_loaded(dbc_id)
        if loaded is None:
            raise HTTPException(status_code=404, detail=f"Unknown DBC ID: {dbc_id}")
        dbc_text = coordinator.dbc_engine.export_dbc_string(dbc_id)
        return PlainTextResponse(
            content=dbc_text,
            headers={
                "Content-Disposition": f'attachment; filename="{loaded.filename}"',
            },
        )

    # ---------------- Transmit Endpoints ----------------

    @app.get("/api/transmit/messages")
    async def list_tx_messages() -> list[dict[str, Any]]:
        return [row.model_dump() for row in coordinator.tx_messages.values()]

    @app.post("/api/transmit/messages")
    async def create_tx_message(draft: TxMessageDraft) -> dict[str, Any]:
        try:
            return coordinator.save_tx_message(draft).model_dump()
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.put("/api/transmit/messages/{message_id}")
    async def update_tx_message(message_id: str, draft: TxMessageDraft) -> dict[str, Any]:
        try:
            return coordinator.save_tx_message(draft, message_id).model_dump()
        except (KeyError, ValueError, RuntimeError) as exc:
            raise _tx_message_error(exc) from exc

    @app.delete("/api/transmit/messages/{message_id}")
    async def delete_tx_message(message_id: str) -> dict[str, bool]:
        try:
            coordinator.delete_tx_message(message_id)
            return {"removed": True}
        except (KeyError, RuntimeError) as exc:
            raise _tx_message_error(exc) from exc

    @app.post("/api/transmit/messages/{message_id}/start")
    async def start_tx_message(
        message_id: str, req: TxMessageStartRequest | None = None
    ) -> dict[str, Any]:
        try:
            token = req.confirmation_token if req else None
            return (await coordinator.start_tx_message(message_id, token)).model_dump()
        except (KeyError, ValueError, RuntimeError) as exc:
            raise _tx_message_error(exc) from exc

    @app.post("/api/transmit/messages/{message_id}/confirm")
    async def confirm_tx_message(message_id: str) -> dict[str, Any]:
        try:
            return coordinator.confirm_tx_message(message_id).model_dump()
        except (KeyError, ValueError, RuntimeError) as exc:
            raise _tx_message_error(exc) from exc

    @app.post("/api/transmit/confirm")
    async def confirm_transmit(req: TransmitPayload) -> dict[str, Any]:
        try:
            return coordinator.confirm_transmit(req).model_dump()
        except (KeyError, ValueError, RuntimeError) as exc:
            raise _tx_message_error(exc) from exc

    @app.get("/api/transmit/jobs")
    async def list_tx_jobs() -> list[dict[str, Any]]:
        return [j.model_dump() for j in coordinator.list_transmit_jobs()]

    @app.post("/api/transmit/send")
    async def send_transmit(req: TransmitRequest) -> dict[str, Any]:
        try:
            info = await coordinator.transmit(req)
            return info.model_dump()
        except TxConfirmationError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except (ValueError, KeyError, RuntimeError) as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.delete("/api/transmit/jobs/{job_id}")
    async def stop_tx_job(job_id: str) -> dict[str, Any]:
        removed = await coordinator.stop_transmit_job(job_id)
        return {"stopped": removed, "job_id": job_id}

    # ---------------- Logging & Replay Endpoints ----------------

    @app.post("/api/logging/start")
    async def start_logging(req: LoggingStartRequest) -> dict[str, Any]:
        try:
            st = coordinator.logger.start(fmt=req.format, filename=req.filename)
        except (ValueError, OSError) as exc:
            raise _recording_error(exc) from exc
        return st.__dict__

    @app.post("/api/logging/stop")
    async def stop_logging() -> dict[str, Any]:
        st = coordinator.logger.stop()
        return st.__dict__

    @app.get("/api/logging/files")
    async def list_log_files() -> list[dict[str, Any]]:
        return coordinator.logger.list_files()

    @app.post("/api/logging/upload")
    async def upload_log_file(file: UploadFile = File(...)) -> dict[str, Any]:
        if (file.size or 0) > MAX_LOG_UPLOAD_BYTES:
            raise HTTPException(
                status_code=413,
                detail=f"Log file is larger than {MAX_LOG_UPLOAD_BYTES // 1024**2} MB",
            )
        try:
            dest = await asyncio.to_thread(
                coordinator.logger.import_file, file.filename or "", file.file
            )
        except (ValueError, OSError) as exc:
            raise _recording_error(exc) from exc
        return {"filename": dest.name, "size_bytes": dest.stat().st_size}

    @app.get("/api/logging/download/{filename}")
    async def download_log_file(filename: str) -> FileResponse:
        target = coordinator.logger.recordings_dir / Path(filename).name
        if not target.exists():
            raise HTTPException(status_code=404, detail="Log file not found")
        return FileResponse(path=str(target), filename=target.name)

    @app.get("/api/logging/trigger")
    async def get_logging_trigger() -> dict[str, Any]:
        return coordinator.get_logging_trigger().model_dump()

    @app.put("/api/logging/trigger")
    async def set_logging_trigger(req: LoggingTriggerConfig) -> dict[str, Any]:
        try:
            return coordinator.set_logging_trigger(req).model_dump()
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.post("/api/logging/compare")
    async def compare_logs(req: LoggingCompareRequest) -> Response:
        channel_dbc_ids, dbc_snapshot = coordinator.snapshot_compare_context()
        try:
            payload_json = await asyncio.to_thread(
                coordinator.compare_logs_json,
                req.files,
                channel_dbc_ids=channel_dbc_ids,
                dbc_engine=dbc_snapshot,
            )
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return Response(content=payload_json, media_type="application/json")

    @app.post("/api/logging/traffic/analyze")
    async def analyze_traffic_log_endpoint(req: TrafficAnalysisRequest) -> dict[str, Any]:
        channel_dbc_ids, dbc_snapshot = coordinator.snapshot_compare_context()
        try:
            return await asyncio.to_thread(
                coordinator.analyze_traffic_log,
                filename=req.filename,
                channel=req.channel,
                bitrate=req.bitrate,
                bucket_count=req.bucket_count,
                max_frames=req.max_frames,
                max_anomalies=req.max_anomalies,
                cycle_tolerance_pct=req.cycle_tolerance_pct,
                channel_dbc_ids=channel_dbc_ids,
                dbc_engine=dbc_snapshot,
            )
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.post("/api/logging/j1939/analyze")
    async def analyze_j1939_log_endpoint(req: J1939DiagnosticsRequest) -> dict[str, Any]:
        channel_dbc_ids, dbc_snapshot = coordinator.snapshot_compare_context()
        try:
            return await asyncio.to_thread(
                coordinator.analyze_j1939_log,
                filename=req.filename,
                channel=req.channel,
                max_frames=req.max_frames,
                max_timeline_events=req.max_timeline_events,
                max_faults=req.max_faults,
                channel_dbc_ids=channel_dbc_ids,
                dbc_engine=dbc_snapshot,
            )
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.post("/api/logging/uds/inspect")
    async def inspect_uds_log_endpoint(req: UdsLogInspectRequest) -> dict[str, Any]:
        try:
            return await asyncio.to_thread(
                coordinator.inspect_uds_log,
                filename=req.filename,
                channel=req.channel,
                request_id=req.request_id,
                response_id=req.response_id,
                is_extended=req.is_extended,
                max_frames=req.max_frames,
                max_records=req.max_records,
            )
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.post("/api/logging/review/open")
    async def open_recording_review_endpoint(req: RecordingReviewOpenRequest) -> dict[str, Any]:
        channel_dbc_ids, dbc_snapshot = coordinator.snapshot_compare_context()
        try:
            path = coordinator.logger.resolve_recording_path(req.filename)
            return await asyncio.to_thread(
                open_recording_review,
                path,
                filename=path.name,
                channel_dbc_ids=channel_dbc_ids,
                dbc_engine=dbc_snapshot,
            )
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.post("/api/logging/review/frames")
    async def review_recording_frames_endpoint(req: RecordingReviewFramesRequest) -> dict[str, Any]:
        channel_dbc_ids, dbc_snapshot = coordinator.snapshot_compare_context()
        try:
            path = coordinator.logger.resolve_recording_path(req.filename)
            return await asyncio.to_thread(
                get_review_frame_window,
                path,
                filename=path.name,
                time_s=req.time_s,
                limit=req.limit,
                before=req.before,
                signal_keys=req.signal_keys,
                client_id=req.client_id,
                channel_dbc_ids=channel_dbc_ids,
                dbc_engine=dbc_snapshot,
            )
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.post("/api/logging/review/signals")
    async def review_recording_signals_endpoint(req: RecordingReviewSignalsRequest) -> dict[str, Any]:
        channel_dbc_ids, dbc_snapshot = coordinator.snapshot_compare_context()
        try:
            path = coordinator.logger.resolve_recording_path(req.filename)
            return await asyncio.to_thread(
                get_review_signal_series,
                path,
                filename=path.name,
                signal_keys=req.signal_keys,
                start_s=req.start_s,
                end_s=req.end_s,
                buckets=req.buckets,
                client_id=req.client_id,
                channel_dbc_ids=channel_dbc_ids,
                dbc_engine=dbc_snapshot,
            )
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.post("/api/logging/report/pdf")
    async def generate_logging_pdf_report(req: LoggingPdfReportRequest) -> Response:
        channel_dbc_ids, dbc_snapshot = coordinator.snapshot_compare_context()
        try:
            pdf_bytes, attachment_name = await asyncio.to_thread(
                coordinator.generate_log_pdf_report,
                req,
                channel_dbc_ids=channel_dbc_ids,
                dbc_engine=dbc_snapshot,
            )
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return Response(
            content=pdf_bytes,
            media_type="application/pdf",
            headers={
                "Content-Disposition": f'attachment; filename="{attachment_name}"',
            },
        )

    @app.post("/api/replay/start")
    async def start_replay(req: ReplayStartRequest) -> dict[str, Any]:
        target = coordinator.logger.recordings_dir / Path(req.filename).name
        if not target.exists():
            raise HTTPException(status_code=404, detail=f"Recording '{req.filename}' not found")
        try:
            st = await coordinator.replayer.start(
                filepath=target,
                speed=req.speed,
                channel_override=req.channel_override,
                known_channels=coordinator.channels,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return st.__dict__

    @app.post("/api/replay/stop")
    async def stop_replay() -> dict[str, Any]:
        st = await coordinator.replayer.stop()
        return st.__dict__

    # ---------------- COVESA VSS Model Endpoints ----------------

    @app.get("/api/vss/model")
    async def get_vss_model() -> dict[str, Any]:
        return app.state.vss_model.to_snapshot().model_dump()

    @app.post("/api/vss/load-sample")
    async def load_sample_vss_model() -> dict[str, Any]:
        model = load_default_sample_vss()
        app.state.vss_model = model
        app.state.vss_mappings = _revalidate_vss_mappings(model, app.state.vss_mappings)
        return app.state.vss_model.to_snapshot().model_dump()

    @app.post("/api/vss/load")
    async def load_custom_vss_model(payload: dict[str, Any]) -> dict[str, Any]:
        content = payload.get("content")
        version = payload.get("version")
        source = payload.get("source")
        license_name = payload.get("license")
        try:
            if isinstance(content, str):
                model = load_vss_json(
                    content,
                    version=version if isinstance(version, str) else None,
                    source=source if isinstance(source, str) else None,
                    license_name=license_name if isinstance(license_name, str) else None,
                )
            else:
                model = load_vss_dict(
                    content,
                    version=version if isinstance(version, str) else None,
                    source=source if isinstance(source, str) else None,
                    license_name=license_name if isinstance(license_name, str) else None,
                )
        except VssModelError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        app.state.vss_model = model
        app.state.vss_mappings = _revalidate_vss_mappings(model, app.state.vss_mappings)
        return model.to_snapshot().model_dump()

    @app.delete("/api/vss/model")
    async def clear_vss_model() -> dict[str, Any]:
        app.state.vss_model = VssModel.empty()
        app.state.vss_mappings = []
        return app.state.vss_model.to_snapshot().model_dump()

    @app.get("/api/vss/nodes/{vss_path:path}")
    async def get_vss_node(vss_path: str) -> dict[str, Any]:
        node = app.state.vss_model.get_node(vss_path)
        if node is None:
            raise HTTPException(status_code=404, detail=f"VSS node '{vss_path}' not found")
        return node.model_dump()

    @app.get("/api/vss/mappings")
    async def list_vss_mappings() -> dict[str, Any]:
        return {
            "mappings": [m.model_dump() for m in app.state.vss_mappings],
        }

    @app.post("/api/vss/mappings")
    async def add_vss_mapping(mapping: DbcVssMapping) -> dict[str, Any]:
        if app.state.vss_model.is_empty:
            raise HTTPException(status_code=400, detail="VSS model is not loaded")
        try:
            mapper = DbcToVssMapper(app.state.vss_model, app.state.vss_mappings)
            mapper.register(mapping)
        except VssMappingError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        app.state.vss_mappings = mapper.list_mappings()
        return {
            "mapping": mapping.model_dump(),
            "mappings": [m.model_dump() for m in app.state.vss_mappings],
        }

    @app.delete("/api/vss/mappings")
    async def delete_vss_mapping(
        dbc_message: str,
        dbc_signal: str,
        vss_path: str,
    ) -> dict[str, Any]:
        before = len(app.state.vss_mappings)
        app.state.vss_mappings = [
            m
            for m in app.state.vss_mappings
            if not (
                m.dbc_message == dbc_message
                and m.dbc_signal == dbc_signal
                and m.vss_path == vss_path
            )
        ]
        if len(app.state.vss_mappings) == before:
            raise HTTPException(
                status_code=404,
                detail=f"Mapping {dbc_message}.{dbc_signal} -> {vss_path} not found",
            )
        return {
            "removed": True,
            "mappings": [m.model_dump() for m in app.state.vss_mappings],
        }

    @app.get("/api/vss/suggestions")
    async def get_vss_mapping_suggestions(
        dbc_id: str | None = None,
        min_score: float = 0.45,
        ambiguity_margin: float = 0.12,
    ) -> dict[str, Any]:
        if app.state.vss_model.is_empty:
            raise HTTPException(status_code=400, detail="VSS model is not loaded")
        dbc_ids = [dbc_id] if dbc_id else None
        try:
            report = suggest_mappings_from_dbc_engine(
                app.state.vss_model,
                coordinator.dbc_engine,
                dbc_ids=dbc_ids,
                existing_mappings=app.state.vss_mappings,
                min_score=min_score,
                ambiguity_margin=ambiguity_margin,
            )
        except VssMappingError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return report.model_dump()

    @app.get("/api/vss/values")
    async def get_vss_mapped_values(limit: int = 300) -> dict[str, Any]:
        if app.state.vss_model.is_empty or not app.state.vss_mappings:
            return {
                "loaded": not app.state.vss_model.is_empty,
                "mapping_count": len(app.state.vss_mappings),
                "samples": [],
                "issues": [],
            }
        latest_samples: dict[str, MappedVssSample] = {}
        latest_issues: dict[str, MappingIssue] = {}
        for frame in coordinator.get_recent_frames(limit=min(limit, 2000)):
            if not frame.message_name:
                continue
            pgn = frame.j1939.pgn if frame.j1939 is not None else None
            try:
                raw_len = (
                    len(bytes.fromhex(frame.data_hex.replace(" ", "")))
                    if frame.data_hex
                    else frame.dlc
                )
            except ValueError:
                raw_len = frame.dlc
            res = _evaluate_registered_vss_mappings(
                app.state.vss_model,
                app.state.vss_mappings,
                frame.message_name,
                frame.signals,
                timestamp=frame.timestamp,
                pgn=pgn,
                raw_payload_len=raw_len,
            )
            for sample in res.samples:
                latest_samples[sample.vss_path] = sample
                latest_issues.pop(sample.vss_path, None)
            for issue in res.issues:
                latest_issues[issue.vss_path] = issue
                latest_samples.pop(issue.vss_path, None)
        return {
            "loaded": True,
            "mapping_count": len(app.state.vss_mappings),
            "samples": [s.model_dump() for s in latest_samples.values()],
            "issues": [i.model_dump() for i in latest_issues.values()],
        }

    @app.post("/api/vss/evaluate")
    async def evaluate_vss_signals(payload: dict[str, Any]) -> dict[str, Any]:
        if app.state.vss_model.is_empty:
            raise HTTPException(status_code=400, detail="VSS model is not loaded")
        dbc_message = payload.get("dbc_message")
        signals = payload.get("signals")
        timestamp = payload.get("timestamp")
        pgn = payload.get("pgn")
        if not isinstance(dbc_message, str) or not dbc_message.strip():
            raise HTTPException(status_code=400, detail="dbc_message must be a non-empty string")
        if not isinstance(signals, dict):
            raise HTTPException(status_code=400, detail="signals must be a JSON object")
        resolved_timestamp: float | None = None
        if timestamp is not None:
            if isinstance(timestamp, bool) or not isinstance(timestamp, (int, float)):
                raise HTTPException(status_code=400, detail="timestamp must be a finite number")
            try:
                resolved_timestamp = float(timestamp)
            except OverflowError as exc:
                raise HTTPException(status_code=400, detail="timestamp is out of range") from exc
            if not math.isfinite(resolved_timestamp):
                raise HTTPException(status_code=400, detail="timestamp must be a finite number")
        result = _evaluate_registered_vss_mappings(
            app.state.vss_model,
            app.state.vss_mappings,
            dbc_message,
            signals,
            timestamp=resolved_timestamp,
            pgn=pgn if isinstance(pgn, int) and not isinstance(pgn, bool) else None,
        )
        return result.model_dump()

    # ---------------- Read-Only Python Automation Scripts ----------------

    @app.get("/api/scripts")
    async def list_scripts() -> dict[str, Any]:
        return {
            "scripts": coordinator.script_store.list_scripts(),
            "templates": coordinator.script_store.list_templates(),
        }

    @app.post("/api/scripts/validate")
    async def validate_automation_script(req: ScriptValidateRequest) -> dict[str, Any]:
        return validate_script(req.code)

    @app.post("/api/scripts/run")
    async def run_automation_script_endpoint(req: ScriptRunRequest) -> dict[str, Any]:
        ctx = coordinator.build_read_only_script_context(log_filename=req.log_filename)
        return await asyncio.to_thread(
            coordinator.run_automation_script,
            code=req.code,
            timeout_s=req.timeout_s,
            context=ctx,
        )

    @app.get("/api/scripts/{name}")
    async def get_script(name: str) -> dict[str, Any]:
        try:
            return coordinator.script_store.read_script(name)
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.put("/api/scripts/{name}")
    async def save_script(name: str, req: ScriptSaveRequest) -> dict[str, Any]:
        try:
            return coordinator.script_store.save_script(name, req.code)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.delete("/api/scripts/{name}")
    async def delete_script(name: str) -> dict[str, Any]:
        try:
            coordinator.script_store.delete_script(name)
            return {"deleted": True, "name": name}
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    # ---------------- Real-Time Batched WebSocket Stream ----------------

    @app.websocket("/ws/stream")
    async def websocket_stream(ws: WebSocket) -> None:
        await ws.accept()
        queue = coordinator.subscribe_ws()
        try:
            # Send initial snapshot immediately
            await ws.send_text(coordinator.build_ws_snapshot_json(limit=150))
            while True:
                await asyncio.sleep(0.030)  # ~33 Hz batched push for silky 60 FPS UI
                batch = []
                while not queue.empty() and len(batch) < 250:
                    try:
                        batch.append(queue.get_nowait())
                    except asyncio.QueueEmpty:
                        break
                await ws.send_text(coordinator.build_ws_packet_json("frame_batch", batch))
        except WebSocketDisconnect:
            pass
        except Exception:
            pass
        finally:
            coordinator.unsubscribe_ws(queue)

    app.state.ets2_receiver = ets2_receiver
    app.include_router(create_ets2_router(ets2_receiver))

    if resolved_static is not None and resolved_static.exists():
        app.mount("/", StaticFiles(directory=str(resolved_static), html=True), name="static")

    return app


# For "uvicorn macvector.api.server:app" from the source tree. The packaged engine builds its own app;
# a second one would create its folders inside the installed package, which is read-only on Linux.
if not getattr(sys, "frozen", False):
    app = create_app()
