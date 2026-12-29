"""Explicit DBC-to-VSS signal mapping layer (#1205).

Maps explicitly configured ``(dbc_message, dbc_signal)`` pairs from decoded
CAN/J1939 frames onto validated COVESA VSS paths using the unit/datatype
converter from ``macvector.vss.converter``. Never infers mappings implicitly.
"""

from __future__ import annotations

import math
from typing import Mapping, Sequence

from pydantic import BaseModel, Field

from ..dbc.engine import DbcEngine
from ..models import DecodedSignalValue
from .converter import VssConversionError, convert_for_vss_node, parse_numeric_value
from .loader import VssModel, VssModelError


class VssMappingError(ValueError):
    """Raised when a DBC-to-VSS mapping configuration is invalid."""


class DbcVssMapping(BaseModel):
    """Explicit one-to-one mapping from a DBC signal to a COVESA VSS leaf path."""

    dbc_message: str = Field(..., min_length=1)
    dbc_signal: str = Field(..., min_length=1)
    vss_path: str = Field(..., min_length=1)
    source_unit: str | None = None
    allow_negative: bool | None = None
    scale: float = 1.0
    offset: float = 0.0
    description: str = ""


class MappedVssSample(BaseModel):
    """A single converted VSS signal value produced from a decoded DBC frame."""

    vss_path: str
    value: float | int
    unit: str
    datatype: str
    dbc_message: str
    dbc_signal: str
    source_value: float | int
    source_unit: str
    timestamp: float | None = None


class MappingIssue(BaseModel):
    """Explicit record of a failed conversion during non-strict frame mapping."""

    vss_path: str
    dbc_message: str
    dbc_signal: str
    code: str
    detail: str


class MappingResult(BaseModel):
    """Result of mapping a decoded DBC message or CAN frame into VSS samples."""

    samples: list[MappedVssSample] = Field(default_factory=list)
    issues: list[MappingIssue] = Field(default_factory=list)


class DbcToVssMapper:
    """Registry and evaluator for explicit DBC-to-VSS signal mappings."""

    def __init__(
        self,
        vss_model: VssModel,
        mappings: Sequence[DbcVssMapping] | None = None,
    ) -> None:
        if vss_model.is_empty:
            raise VssMappingError("Cannot create DbcToVssMapper with an empty VSS model")
        self._vss_model = vss_model
        self._by_message: dict[str, list[DbcVssMapping]] = {}
        self._seen_pairs: set[tuple[str, str, str]] = set()
        if mappings:
            for mapping in mappings:
                self.register(mapping)

    def register(self, mapping: DbcVssMapping) -> None:
        """Validate and register an explicit DBC-to-VSS signal mapping."""
        if not math.isfinite(mapping.scale) or not math.isfinite(mapping.offset):
            raise VssMappingError(
                f"Mapping for {mapping.dbc_message}.{mapping.dbc_signal} has non-finite scale/offset"
            )

        try:
            self._vss_model.require_signal(mapping.vss_path)
        except (KeyError, VssModelError) as exc:
            raise VssMappingError(
                f"Invalid VSS target path '{mapping.vss_path}' in mapping "
                f"for {mapping.dbc_message}.{mapping.dbc_signal}: {exc}"
            ) from exc

        key = (mapping.dbc_message, mapping.dbc_signal, mapping.vss_path)
        if key in self._seen_pairs:
            raise VssMappingError(
                f"Duplicate mapping for {mapping.dbc_message}.{mapping.dbc_signal} -> {mapping.vss_path}"
            )

        self._seen_pairs.add(key)
        self._by_message.setdefault(mapping.dbc_message, []).append(mapping)

    def list_mappings(self) -> list[DbcVssMapping]:
        result: list[DbcVssMapping] = []
        for items in self._by_message.values():
            result.extend(items)
        return result

    def map_decoded_signals(
        self,
        message_name: str,
        signals: Mapping[str, DecodedSignalValue | int | float | str],
        *,
        timestamp: float | None = None,
        strict: bool = False,
    ) -> MappingResult:
        """Map decoded signals from ``message_name`` into converted VSS samples."""
        candidates = self._by_message.get(message_name, [])
        if not candidates:
            return MappingResult()

        samples: list[MappedVssSample] = []
        issues: list[MappingIssue] = []

        for mapping in candidates:
            if mapping.dbc_signal not in signals:
                continue

            raw_entry = signals[mapping.dbc_signal]
            if isinstance(raw_entry, DecodedSignalValue):
                raw_val = raw_entry.value
                detected_unit = raw_entry.unit.strip() if raw_entry.unit else None
            else:
                raw_val = raw_entry
                detected_unit = None

            source_unit = mapping.source_unit or detected_unit
            node = self._vss_model.require_signal(mapping.vss_path)

            try:
                numeric_val = parse_numeric_value(raw_val)
                adjusted_val = numeric_val
                if mapping.scale != 1.0 or mapping.offset != 0.0:
                    adjusted_val = numeric_val * mapping.scale + mapping.offset
                    if not math.isfinite(adjusted_val):
                        raise VssConversionError(
                            f"Scaled value overflows finite float range for "
                            f"{mapping.dbc_message}.{mapping.dbc_signal}",
                            code="out_of_range",
                        )

                converted = convert_for_vss_node(
                    node,
                    adjusted_val,
                    source_unit=source_unit,
                    allow_negative=mapping.allow_negative,
                )
            except VssConversionError as exc:
                if strict:
                    raise
                issues.append(
                    MappingIssue(
                        vss_path=mapping.vss_path,
                        dbc_message=mapping.dbc_message,
                        dbc_signal=mapping.dbc_signal,
                        code=exc.code,
                        detail=str(exc),
                    )
                )
                continue

            samples.append(
                MappedVssSample(
                    vss_path=mapping.vss_path,
                    value=converted.value,
                    unit=converted.unit,
                    datatype=converted.datatype,
                    dbc_message=mapping.dbc_message,
                    dbc_signal=mapping.dbc_signal,
                    source_value=converted.source_value,
                    source_unit=converted.source_unit,
                    timestamp=timestamp,
                )
            )

        return MappingResult(samples=samples, issues=issues)

    def map_can_frame(
        self,
        dbc_engine: DbcEngine,
        arbitration_id: int,
        data: bytes,
        *,
        is_extended: bool = False,
        pgn: int | None = None,
        dbc_ids: list[str] | None = None,
        timestamp: float | None = None,
        strict: bool = False,
    ) -> MappingResult:
        """Decode a local/virtual CAN or J1939 frame via ``dbc_engine`` and map to VSS."""
        message_name, _sender, decoded_signals = dbc_engine.decode_frame(
            dbc_ids=dbc_ids,
            arbitration_id=arbitration_id,
            data=data,
            is_extended=is_extended,
            pgn=pgn,
        )
        if not message_name or not decoded_signals:
            return MappingResult()
        return self.map_decoded_signals(
            message_name,
            decoded_signals,
            timestamp=timestamp,
            strict=strict,
        )


def build_j1939_sample_mappings() -> list[DbcVssMapping]:
    """Explicit DBC-to-VSS mappings for ``sample_dbc/j1939_heavy_duty.dbc``."""
    return [
        DbcVssMapping(
            dbc_message="CCVS1",
            dbc_signal="WheelBasedVehicleSpeed",
            vss_path="Vehicle.Speed",
            source_unit="km/h",
            description="SAE J1939 PGN 65265 SPN 84 wheel-based vehicle speed -> Vehicle.Speed",
        ),
        DbcVssMapping(
            dbc_message="EEC1",
            dbc_signal="EngineSpeed",
            vss_path="Vehicle.Powertrain.CombustionEngine.Speed",
            source_unit="rpm",
            description="SAE J1939 PGN 61444 SPN 190 engine speed -> Vehicle.Powertrain.CombustionEngine.Speed",
        ),
    ]


def build_ev_vehicle_speed_mappings() -> list[DbcVssMapping]:
    """Explicit DBC-to-VSS vehicle-speed mapping for ``sample_dbc/powertrain_ev.dbc``."""
    return [
        DbcVssMapping(
            dbc_message="ABS_WheelSpeeds",
            dbc_signal="WheelSpeedFL",
            vss_path="Vehicle.Speed",
            source_unit="km/h",
            description="EV ABS front-left wheel speed -> Vehicle.Speed",
        ),
    ]
