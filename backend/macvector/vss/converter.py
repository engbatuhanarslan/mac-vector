"""Unit and datatype conversions for COVESA VSS speed and RPM signals (#1204).

Provides deterministic conversions between common automotive CAN/DBC units and
canonical COVESA VSS v6.1 units (``km/h`` for ``Vehicle.Speed`` and ``rpm`` for
``Vehicle.Powertrain.CombustionEngine.Speed``), with explicit invalid-value
handling.
"""

from __future__ import annotations

import math
from typing import Any

from pydantic import BaseModel

from .loader import VssNode

# Exact conversion factors to canonical km/h
_SPEED_TO_KMH: dict[str, float] = {
    "km/h": 1.0,
    "kmh": 1.0,
    "kph": 1.0,
    "km/hr": 1.0,
    "m/s": 3.6,
    "mps": 3.6,
    "m/sec": 3.6,
    "mph": 1.609344,
    "mi/h": 1.609344,
}

# Exact conversion factors to canonical rpm
_RPM_TO_RPM: dict[str, float] = {
    "rpm": 1.0,
    "rev/min": 1.0,
    "r/min": 1.0,
    "1/min": 1.0,
    "rps": 60.0,
    "rev/s": 60.0,
    "r/s": 60.0,
    "hz": 60.0,
    "1/s": 60.0,
    "rad/s": 60.0 / (2.0 * math.pi),
    "rad/sec": 60.0 / (2.0 * math.pi),
}

# Integer datatype ranges defined by COVESA VSS
_INT_BOUNDS: dict[str, tuple[int, int]] = {
    "int8": (-(2**7), 2**7 - 1),
    "uint8": (0, 2**8 - 1),
    "int16": (-(2**15), 2**15 - 1),
    "uint16": (0, 2**16 - 1),
    "int32": (-(2**31), 2**31 - 1),
    "uint32": (0, 2**32 - 1),
    "int64": (-(2**63), 2**63 - 1),
    "uint64": (0, 2**64 - 1),
}

_FLOAT32_MAX = 3.4028234663852886e38


class VssConversionError(ValueError):
    """Raised when a signal value, unit, or target VSS datatype is invalid."""

    def __init__(self, message: str, *, code: str = "invalid_value") -> None:
        super().__init__(message)
        self.code = code


class ConvertedVssValue(BaseModel):
    """Result of a validated unit and datatype conversion for a VSS signal."""

    vss_path: str | None = None
    value: float | int
    unit: str
    datatype: str
    source_value: float | int
    source_unit: str


def _normalize_unit(unit: Any) -> str:
    if not isinstance(unit, str) or not unit.strip():
        raise VssConversionError(f"Unit must be a non-empty string, got {unit!r}", code="invalid_unit")
    return unit.strip().lower()


def parse_numeric_value(value: Any) -> float:
    """Parse and validate a finite numeric input (rejecting bool, None, NaN, Inf, and int overflow)."""
    if isinstance(value, bool) or value is None:
        raise VssConversionError(
            f"Expected numeric value, got {type(value).__name__} ({value!r})",
            code="invalid_type",
        )
    if isinstance(value, (int, float)):
        try:
            numeric = float(value)
        except OverflowError as exc:
            raise VssConversionError(
                f"Numeric value overflows finite float range: {value!r}",
                code="out_of_range",
            ) from exc
    elif isinstance(value, str):
        text = value.strip()
        if not text:
            raise VssConversionError("Numeric string value must not be empty", code="invalid_type")
        try:
            numeric = float(text)
        except ValueError as exc:
            raise VssConversionError(
                f"Cannot parse numeric value from string {value!r}",
                code="invalid_type",
            ) from exc
    else:
        raise VssConversionError(
            f"Unsupported value type {type(value).__name__}",
            code="invalid_type",
        )

    if not math.isfinite(numeric):
        raise VssConversionError(
            f"Value must be finite (not NaN or Inf), got {value!r}",
            code="non_finite",
        )
    return numeric


_parse_numeric_value = parse_numeric_value


def coerce_vss_datatype(
    value: float,
    datatype: str,
    *,
    min_value: float | int | None = None,
    max_value: float | int | None = None,
) -> float | int:
    """Validate and coerce a finite numeric value into the requested VSS datatype."""
    if not math.isfinite(value):
        raise VssConversionError(f"Converted value is not finite: {value!r}", code="non_finite")

    if min_value is not None:
        try:
            min_bound = float(min_value)
        except OverflowError as exc:
            raise VssConversionError(f"Minimum bound overflows float range: {min_value!r}", code="out_of_range") from exc
        if not math.isfinite(min_bound):
            raise VssConversionError(f"Minimum bound must be finite: {min_value!r}", code="non_finite")
        if value < min_bound:
            raise VssConversionError(
                f"Value {value} is below minimum {min_value}",
                code="out_of_range",
            )
    if max_value is not None:
        try:
            max_bound = float(max_value)
        except OverflowError as exc:
            raise VssConversionError(f"Maximum bound overflows float range: {max_value!r}", code="out_of_range") from exc
        if not math.isfinite(max_bound):
            raise VssConversionError(f"Maximum bound must be finite: {max_value!r}", code="non_finite")
        if value > max_bound:
            raise VssConversionError(
                f"Value {value} exceeds maximum {max_value}",
                code="out_of_range",
            )

    if datatype == "float":
        if abs(value) > _FLOAT32_MAX:
            raise VssConversionError(
                f"Value {value} exceeds IEEE 754 float32 range",
                code="out_of_range",
            )
        return float(value)

    if datatype == "double":
        return float(value)

    if datatype in _INT_BOUNDS:
        lo, hi = _INT_BOUNDS[datatype]
        rounded = int(round(value))
        if rounded < lo or rounded > hi:
            raise VssConversionError(
                f"Value {value} (rounded {rounded}) is out of range for {datatype} [{lo}, {hi}]",
                code="out_of_range",
            )
        return rounded

    raise VssConversionError(
        f"Unsupported numeric VSS datatype {datatype!r}",
        code="unsupported_datatype",
    )


def convert_speed(
    value: Any,
    from_unit: str = "km/h",
    *,
    target_unit: str = "km/h",
    datatype: str = "float",
    allow_negative: bool = True,
    min_value: float | int | None = None,
    max_value: float | int | None = None,
    vss_path: str | None = "Vehicle.Speed",
) -> ConvertedVssValue:
    """Convert a vehicle speed measurement to the target speed unit (default ``km/h``) and VSS datatype."""
    numeric = _parse_numeric_value(value)
    src_key = _normalize_unit(from_unit)
    dst_key = _normalize_unit(target_unit)

    if src_key not in _SPEED_TO_KMH:
        raise VssConversionError(
            f"Unsupported speed source unit {from_unit!r}; supported: km/h, m/s, mph",
            code="unsupported_unit",
        )
    if dst_key not in _SPEED_TO_KMH:
        raise VssConversionError(
            f"Unsupported speed target unit {target_unit!r}; supported: km/h, m/s, mph",
            code="unsupported_unit",
        )

    kmh_value = numeric * _SPEED_TO_KMH[src_key]
    converted = kmh_value / _SPEED_TO_KMH[dst_key]
    if not math.isfinite(converted):
        raise VssConversionError(
            f"Converted speed value overflows finite float range for {value!r} {from_unit}",
            code="out_of_range",
        )

    if not allow_negative and converted < 0.0:
        raise VssConversionError(
            f"Negative speed value {converted} {target_unit} is not allowed",
            code="negative_not_allowed",
        )

    coerced = coerce_vss_datatype(converted, datatype, min_value=min_value, max_value=max_value)
    canonical_target_unit = "km/h" if dst_key in {"km/h", "kmh", "kph", "km/hr"} else target_unit.strip()

    return ConvertedVssValue(
        vss_path=vss_path,
        value=coerced,
        unit=canonical_target_unit,
        datatype=datatype,
        source_value=numeric,
        source_unit=from_unit.strip(),
    )


def convert_rpm(
    value: Any,
    from_unit: str = "rpm",
    *,
    target_unit: str = "rpm",
    datatype: str = "float",
    allow_negative: bool = False,
    min_value: float | int | None = None,
    max_value: float | int | None = None,
    vss_path: str | None = "Vehicle.Powertrain.CombustionEngine.Speed",
) -> ConvertedVssValue:
    """Convert an engine rotational speed measurement to the target unit (default ``rpm``) and VSS datatype."""
    numeric = _parse_numeric_value(value)
    src_key = _normalize_unit(from_unit)
    dst_key = _normalize_unit(target_unit)

    if src_key not in _RPM_TO_RPM:
        raise VssConversionError(
            f"Unsupported RPM source unit {from_unit!r}; supported: rpm, rps/Hz, rad/s",
            code="unsupported_unit",
        )
    if dst_key not in _RPM_TO_RPM:
        raise VssConversionError(
            f"Unsupported RPM target unit {target_unit!r}; supported: rpm, rps/Hz, rad/s",
            code="unsupported_unit",
        )

    rpm_value = numeric * _RPM_TO_RPM[src_key]
    converted = rpm_value / _RPM_TO_RPM[dst_key]
    if not math.isfinite(converted):
        raise VssConversionError(
            f"Converted RPM value overflows finite float range for {value!r} {from_unit}",
            code="out_of_range",
        )

    if not allow_negative and converted < 0.0:
        raise VssConversionError(
            f"Negative RPM value {converted} {target_unit} is not allowed",
            code="negative_not_allowed",
        )

    coerced = coerce_vss_datatype(converted, datatype, min_value=min_value, max_value=max_value)
    canonical_target_unit = "rpm" if dst_key in {"rpm", "rev/min", "r/min", "1/min"} else target_unit.strip()

    return ConvertedVssValue(
        vss_path=vss_path,
        value=coerced,
        unit=canonical_target_unit,
        datatype=datatype,
        source_value=numeric,
        source_unit=from_unit.strip(),
    )


def convert_for_vss_node(
    node: VssNode,
    value: Any,
    source_unit: str | None = None,
    *,
    allow_negative: bool | None = None,
) -> ConvertedVssValue:
    """Convert a source measurement into the unit and datatype required by ``node``."""
    if node.type == "branch" or not node.datatype:
        raise VssConversionError(
            f"Cannot convert value for non-signal VSS node '{node.path}'",
            code="invalid_node",
        )

    target_unit = node.unit or ""
    if not target_unit:
        raise VssConversionError(
            f"VSS node '{node.path}' has no unit defined for unit conversion",
            code="unsupported_unit",
        )

    effective_source_unit = source_unit if source_unit is not None else target_unit
    target_key = _normalize_unit(target_unit)

    if target_key in _SPEED_TO_KMH:
        return convert_speed(
            value,
            from_unit=effective_source_unit,
            target_unit=target_unit,
            datatype=node.datatype,
            allow_negative=True if allow_negative is None else allow_negative,
            min_value=node.min,
            max_value=node.max,
            vss_path=node.path,
        )

    if target_key in _RPM_TO_RPM:
        return convert_rpm(
            value,
            from_unit=effective_source_unit,
            target_unit=target_unit,
            datatype=node.datatype,
            allow_negative=False if allow_negative is None else allow_negative,
            min_value=node.min,
            max_value=node.max,
            vss_path=node.path,
        )

    raise VssConversionError(
        f"No converter registered for VSS node '{node.path}' unit {target_unit!r}",
        code="unsupported_unit",
    )
