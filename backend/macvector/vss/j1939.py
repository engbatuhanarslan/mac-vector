"""SAE J1939 SPN 190 (Engine Speed) to COVESA VSS mapping (#1206).

Maps decoded SAE J1939 PGN 61444 (EEC1) SPN 190 (Engine Speed) signals onto the
pinned COVESA VSS v6.1 path ``Vehicle.Powertrain.CombustionEngine.Speed``
(``float``, ``rpm``) with explicit handling for valid, missing, unavailable,
error-indicator, and out-of-range inputs.
"""

from __future__ import annotations

from typing import Mapping

from ..dbc.engine import DbcEngine
from ..j1939.decoder import decode_j1939_id
from ..models import DecodedSignalValue
from .converter import VssConversionError, convert_for_vss_node, parse_numeric_value
from .loader import VssModel, VssModelError, load_default_sample_vss
from .mapper import MappedVssSample, MappingIssue, MappingResult, VssMappingError

J1939_EEC1_PGN = 61444  # 0xF004 Electronic Engine Controller 1
J1939_ENGINE_SPEED_SPN = 190
J1939_ENGINE_SPEED_SIGNAL = "EngineSpeed"
VSS_ENGINE_SPEED_PATH = "Vehicle.Powertrain.CombustionEngine.Speed"

# SAE J1939-71 16-bit SPN 190 (0.125 rpm/bit, offset 0) raw ranges
J1939_SPN190_RESOLUTION_RPM = 0.125
J1939_SPN190_MAX_VALID_RAW = 0xFAFF  # 64255 -> 8031.875 rpm
J1939_SPN190_ERROR_MIN_RAW = 0xFE00  # 65024 -> 8128.000 rpm
J1939_SPN190_ERROR_MAX_RAW = 0xFEFF  # 65279 -> 8159.875 rpm
J1939_SPN190_UNAVAILABLE_MIN_RAW = 0xFF00  # 65280 -> 8160.000 rpm
J1939_SPN190_UNAVAILABLE_MAX_RAW = 0xFFFF  # 65535 -> 8191.875 rpm

J1939_SPN190_MAX_VALID_RPM = J1939_SPN190_MAX_VALID_RAW * J1939_SPN190_RESOLUTION_RPM
J1939_SPN190_ERROR_MIN_RPM = J1939_SPN190_ERROR_MIN_RAW * J1939_SPN190_RESOLUTION_RPM
J1939_SPN190_ERROR_MAX_RPM = J1939_SPN190_ERROR_MAX_RAW * J1939_SPN190_RESOLUTION_RPM
J1939_SPN190_UNAVAILABLE_MIN_RPM = (
    J1939_SPN190_UNAVAILABLE_MIN_RAW * J1939_SPN190_RESOLUTION_RPM
)
J1939_SPN190_UNAVAILABLE_MAX_RPM = (
    J1939_SPN190_UNAVAILABLE_MAX_RAW * J1939_SPN190_RESOLUTION_RPM
)

# Minimum EEC1 payload length containing SPN 190 (bits 24..39 -> bytes 3..4)
J1939_EEC1_SPN190_MIN_BYTES = 5

_UNAVAILABLE_LABELS = frozenset(
    {
        "notavailable",
        "not available",
        "not_available",
        "unavailable",
        "n/a",
        "na",
        "not requested",
        "not_requested",
    }
)
_ERROR_LABELS = frozenset(
    {
        "error",
        "errorindicator",
        "error indicator",
        "error_indicator",
        "fault",
    }
)


def _normalize_label(text: str | None) -> str:
    if not text:
        return ""
    return " ".join(text.strip().lower().split())


def _classify_j1939_spn190_rpm(rpm_value: float) -> tuple[str, str] | None:
    """Return ``(issue_code, detail)`` if ``rpm_value`` falls in a J1939 SPN 190 sentinel/invalid band."""
    if J1939_SPN190_UNAVAILABLE_MIN_RPM <= rpm_value <= J1939_SPN190_UNAVAILABLE_MAX_RPM:
        return (
            "j1939_unavailable",
            f"J1939 SPN 190 reports Not Available ({rpm_value} rpm; raw 0xFF00..0xFFFF)",
        )
    if J1939_SPN190_ERROR_MIN_RPM <= rpm_value <= J1939_SPN190_ERROR_MAX_RPM:
        return (
            "j1939_error",
            f"J1939 SPN 190 reports Error Indicator ({rpm_value} rpm; raw 0xFE00..0xFEFF)",
        )
    if J1939_SPN190_MAX_VALID_RPM < rpm_value < J1939_SPN190_ERROR_MIN_RPM:
        return (
            "j1939_reserved",
            f"J1939 SPN 190 value {rpm_value} rpm is in parameter-specific/reserved range (> {J1939_SPN190_MAX_VALID_RPM} rpm)",
        )
    # Converted units can land between the last error code and first NA code.
    if rpm_value > J1939_SPN190_MAX_VALID_RPM:
        return (
            "out_of_range",
            f"J1939 SPN 190 value {rpm_value} rpm exceeds maximum valid range ({J1939_SPN190_MAX_VALID_RPM} rpm)",
        )
    return None


def _classify_j1939_spn190_raw(raw_u16: int) -> tuple[str, str] | None:
    """Return ``(issue_code, detail)`` if raw 16-bit SPN 190 word is a J1939 sentinel."""
    if J1939_SPN190_UNAVAILABLE_MIN_RAW <= raw_u16 <= J1939_SPN190_UNAVAILABLE_MAX_RAW:
        return (
            "j1939_unavailable",
            f"J1939 SPN 190 raw value 0x{raw_u16:04X} indicates Not Available",
        )
    if J1939_SPN190_ERROR_MIN_RAW <= raw_u16 <= J1939_SPN190_ERROR_MAX_RAW:
        return (
            "j1939_error",
            f"J1939 SPN 190 raw value 0x{raw_u16:04X} indicates Error Indicator",
        )
    if J1939_SPN190_MAX_VALID_RAW < raw_u16 < J1939_SPN190_ERROR_MIN_RAW:
        return (
            "j1939_reserved",
            f"J1939 SPN 190 raw value 0x{raw_u16:04X} is in reserved/parameter-specific range",
        )
    return None


class J1939EngineSpeedMapper:
    """Maps decoded SAE J1939 SPN 190 (Engine Speed) to pinned VSS engine speed path."""

    def __init__(
        self,
        vss_model: VssModel,
        *,
        vss_path: str = VSS_ENGINE_SPEED_PATH,
        pgn: int = J1939_EEC1_PGN,
        spn: int = J1939_ENGINE_SPEED_SPN,
        signal_name: str = J1939_ENGINE_SPEED_SIGNAL,
    ) -> None:
        if vss_model.is_empty:
            raise VssMappingError("Cannot create J1939EngineSpeedMapper with an empty VSS model")
        try:
            node = vss_model.require_signal(vss_path)
        except (KeyError, VssModelError) as exc:
            raise VssMappingError(f"Invalid VSS engine speed path '{vss_path}': {exc}") from exc

        if (node.unit or "").strip().lower() not in {"rpm", "rev/min", "r/min", "1/min"}:
            raise VssMappingError(
                f"VSS target path '{vss_path}' must use rotational-speed unit 'rpm', got {node.unit!r}"
            )

        self._vss_model = vss_model
        self.vss_path = vss_path
        self.pgn = pgn
        self.spn = spn
        self.signal_name = signal_name

    def _record_issue(
        self,
        *,
        message_name: str,
        signal_name: str,
        code: str,
        detail: str,
        strict: bool,
    ) -> MappingResult:
        if strict:
            raise VssConversionError(detail, code=code)
        return MappingResult(
            samples=[],
            issues=[
                MappingIssue(
                    vss_path=self.vss_path,
                    dbc_message=message_name,
                    dbc_signal=signal_name,
                    code=code,
                    detail=detail,
                )
            ],
        )

    def _find_spn_signal(
        self,
        signals: Mapping[str, DecodedSignalValue | int | float | str | None],
    ) -> tuple[str, DecodedSignalValue | int | float | str | None] | None:
        # 1. Prefer explicit J1939 SPN metadata match (e.g. BA_ "SPN" ... 190)
        for name, entry in signals.items():
            if isinstance(entry, DecodedSignalValue) and entry.spn == self.spn:
                return name, entry
        # 2. Use the name only when the DBC does not identify another SPN.
        if self.signal_name in signals:
            entry = signals[self.signal_name]
            if not isinstance(entry, DecodedSignalValue) or entry.spn is None:
                return self.signal_name, entry
        return None

    def map_decoded_signals(
        self,
        signals: Mapping[str, DecodedSignalValue | int | float | str | None] | None,
        *,
        message_name: str = "EEC1",
        pgn: int | None = None,
        source_unit: str | None = None,
        timestamp: float | None = None,
        strict: bool = False,
    ) -> MappingResult:
        """Map decoded J1939 signals containing SPN 190 onto ``Vehicle.Powertrain.CombustionEngine.Speed``."""
        if pgn is not None and pgn != self.pgn:
            return self._record_issue(
                message_name=message_name,
                signal_name=self.signal_name,
                code="wrong_pgn",
                detail=f"Expected J1939 PGN {self.pgn} (EEC1) for SPN {self.spn}, got PGN {pgn}",
                strict=strict,
            )

        if not signals:
            return self._record_issue(
                message_name=message_name,
                signal_name=self.signal_name,
                code="missing_signal",
                detail=f"J1939 SPN {self.spn} ({self.signal_name}) is missing: no decoded signals provided",
                strict=strict,
            )

        found = self._find_spn_signal(signals)
        if found is None:
            return self._record_issue(
                message_name=message_name,
                signal_name=self.signal_name,
                code="missing_signal",
                detail=f"J1939 SPN {self.spn} ({self.signal_name}) is missing from message '{message_name}'",
                strict=strict,
            )

        sig_name, entry = found
        if entry is None:
            return self._record_issue(
                message_name=message_name,
                signal_name=sig_name,
                code="missing_signal",
                detail=f"J1939 SPN {self.spn} ({sig_name}) value is None",
                strict=strict,
            )

        if isinstance(entry, DecodedSignalValue):
            raw_val = entry.value
            detected_unit = entry.unit.strip() if entry.unit else None
            label_norm = _normalize_label(entry.label)
        else:
            raw_val = entry
            detected_unit = None
            label_norm = ""

        if label_norm in _UNAVAILABLE_LABELS:
            return self._record_issue(
                message_name=message_name,
                signal_name=sig_name,
                code="j1939_unavailable",
                detail=f"J1939 SPN {self.spn} ({sig_name}) label indicates Not Available ({entry.label!r})"
                if isinstance(entry, DecodedSignalValue)
                else f"J1939 SPN {self.spn} ({sig_name}) indicates Not Available",
                strict=strict,
            )
        if label_norm in _ERROR_LABELS:
            return self._record_issue(
                message_name=message_name,
                signal_name=sig_name,
                code="j1939_error",
                detail=f"J1939 SPN {self.spn} ({sig_name}) label indicates Error ({entry.label!r})"
                if isinstance(entry, DecodedSignalValue)
                else f"J1939 SPN {self.spn} ({sig_name}) indicates Error",
                strict=strict,
            )

        if isinstance(raw_val, str):
            val_norm = _normalize_label(raw_val)
            if val_norm in _UNAVAILABLE_LABELS:
                return self._record_issue(
                    message_name=message_name,
                    signal_name=sig_name,
                    code="j1939_unavailable",
                    detail=f"J1939 SPN {self.spn} ({sig_name}) value {raw_val!r} indicates Not Available",
                    strict=strict,
                )
            if val_norm in _ERROR_LABELS:
                return self._record_issue(
                    message_name=message_name,
                    signal_name=sig_name,
                    code="j1939_error",
                    detail=f"J1939 SPN {self.spn} ({sig_name}) value {raw_val!r} indicates Error",
                    strict=strict,
                )

        node = self._vss_model.require_signal(self.vss_path)
        effective_unit = source_unit or detected_unit or "rpm"

        try:
            numeric_val = parse_numeric_value(raw_val)
            converted = convert_for_vss_node(
                node,
                numeric_val,
                source_unit=effective_unit,
                allow_negative=False,
            )
        except VssConversionError as exc:
            return self._record_issue(
                message_name=message_name,
                signal_name=sig_name,
                code=exc.code,
                detail=str(exc),
                strict=strict,
            )

        sentinel_issue = _classify_j1939_spn190_rpm(float(converted.value))
        if sentinel_issue is not None:
            issue_code, issue_detail = sentinel_issue
            return self._record_issue(
                message_name=message_name,
                signal_name=sig_name,
                code=issue_code,
                detail=issue_detail,
                strict=strict,
            )

        return MappingResult(
            samples=[
                MappedVssSample(
                    vss_path=self.vss_path,
                    value=converted.value,
                    unit=converted.unit,
                    datatype=converted.datatype,
                    dbc_message=message_name,
                    dbc_signal=sig_name,
                    source_value=converted.source_value,
                    source_unit=converted.source_unit,
                    timestamp=timestamp,
                )
            ],
            issues=[],
        )

    def map_can_frame(
        self,
        dbc_engine: DbcEngine,
        arbitration_id: int,
        data: bytes,
        *,
        is_extended: bool = True,
        pgn: int | None = None,
        dbc_ids: list[str] | None = None,
        timestamp: float | None = None,
        strict: bool = False,
    ) -> MappingResult:
        """Decode a virtual 29-bit J1939 EEC1 frame via ``dbc_engine`` and map SPN 190 to VSS."""
        if not is_extended or not 0 <= arbitration_id <= 0x1FFFFFFF:
            return self._record_issue(
                message_name="EEC1",
                signal_name=self.signal_name,
                code="invalid_frame",
                detail="J1939 SPN 190 requires a 29-bit extended CAN identifier",
                strict=strict,
            )

        resolved_pgn = decode_j1939_id(arbitration_id).pgn
        if resolved_pgn != self.pgn or (pgn is not None and pgn != resolved_pgn):
            return self._record_issue(
                message_name="EEC1",
                signal_name=self.signal_name,
                code="wrong_pgn",
                detail=(
                    f"Expected J1939 PGN {self.pgn} (EEC1) for SPN {self.spn}, "
                    f"CAN identifier gives PGN {resolved_pgn}, supplied PGN {pgn}"
                ),
                strict=strict,
            )

        if len(data) < J1939_EEC1_SPN190_MIN_BYTES:
            return self._record_issue(
                message_name="EEC1",
                signal_name=self.signal_name,
                code="missing_signal",
                detail=(
                    f"J1939 EEC1 payload has only {len(data)} bytes; "
                    f"at least {J1939_EEC1_SPN190_MIN_BYTES} bytes are required for SPN {self.spn}"
                ),
                strict=strict,
            )

        raw_u16 = int.from_bytes(data[3:5], byteorder="little", signed=False)
        raw_sentinel = _classify_j1939_spn190_raw(raw_u16)
        if raw_sentinel is not None:
            issue_code, issue_detail = raw_sentinel
            return self._record_issue(
                message_name="EEC1",
                signal_name=self.signal_name,
                code=issue_code,
                detail=issue_detail,
                strict=strict,
            )

        message_name, _sender, decoded_signals = dbc_engine.decode_frame(
            dbc_ids=dbc_ids,
            arbitration_id=arbitration_id,
            data=data,
            is_extended=True,
            pgn=resolved_pgn,
        )
        if not message_name or not decoded_signals:
            return self._record_issue(
                message_name="EEC1",
                signal_name=self.signal_name,
                code="missing_signal",
                detail=f"No DBC message decoded for J1939 PGN {resolved_pgn}",
                strict=strict,
            )

        return self.map_decoded_signals(
            decoded_signals,
            message_name=message_name,
            pgn=resolved_pgn,
            timestamp=timestamp,
            strict=strict,
        )


def build_j1939_engine_speed_mapper(vss_model: VssModel | None = None) -> J1939EngineSpeedMapper:
    """Create a ``J1939EngineSpeedMapper`` using the pinned COVESA VSS v6.1 sample model by default."""
    model = vss_model if vss_model is not None else load_default_sample_vss()
    return J1939EngineSpeedMapper(model)
