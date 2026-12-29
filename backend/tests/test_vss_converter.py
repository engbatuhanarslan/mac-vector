"""Tests for VSS speed and RPM unit/type conversions and invalid-value handling (#1204)."""

from __future__ import annotations

import math

import pytest

from macvector.vss import (
    VssConversionError,
    coerce_vss_datatype,
    convert_for_vss_node,
    convert_rpm,
    convert_speed,
    load_default_sample_vss,
)


def test_convert_speed_units_to_kmh() -> None:
    kmh = convert_speed(72.5, "km/h")
    assert kmh.value == pytest.approx(72.5)
    assert isinstance(kmh.value, float)
    assert kmh.unit == "km/h"
    assert kmh.datatype == "float"

    mps = convert_speed(10.0, "m/s")
    assert mps.value == pytest.approx(36.0)
    assert mps.unit == "km/h"

    mph = convert_speed(60.0, "mph")
    assert mph.value == pytest.approx(96.56064)
    assert mph.unit == "km/h"

    # Numeric string and negative reverse speed are supported
    rev = convert_speed("-5.0", "m/s")
    assert rev.value == pytest.approx(-18.0)


def test_convert_rpm_units_to_rpm() -> None:
    rpm = convert_rpm(2450.25, "rpm")
    assert rpm.value == pytest.approx(2450.25)
    assert isinstance(rpm.value, float)
    assert rpm.unit == "rpm"
    assert rpm.datatype == "float"

    rps = convert_rpm(50.0, "rps")
    assert rps.value == pytest.approx(3000.0)

    hz = convert_rpm(25.0, "Hz")
    assert hz.value == pytest.approx(1500.0)

    rad_s = convert_rpm(2.0 * math.pi, "rad/s")
    assert rad_s.value == pytest.approx(60.0)


def test_convert_for_vss_node_sample_paths() -> None:
    model = load_default_sample_vss()
    speed_node = model.require_signal("Vehicle.Speed")
    rpm_node = model.require_signal("Vehicle.Powertrain.CombustionEngine.Speed")

    res_speed = convert_for_vss_node(speed_node, 20.0, source_unit="m/s")
    assert res_speed.vss_path == "Vehicle.Speed"
    assert res_speed.value == pytest.approx(72.0)
    assert res_speed.unit == "km/h"
    assert res_speed.datatype == "float"

    res_rpm = convert_for_vss_node(rpm_node, 30.0, source_unit="rps")
    assert res_rpm.vss_path == "Vehicle.Powertrain.CombustionEngine.Speed"
    assert res_rpm.value == pytest.approx(1800.0)
    assert res_rpm.unit == "rpm"
    assert res_rpm.datatype == "float"


def test_explicit_invalid_values_rejected() -> None:
    # NaN / Inf / -Inf
    for bad in (float("nan"), float("inf"), float("-inf"), "NaN", "inf"):
        with pytest.raises(VssConversionError) as exc_info:
            convert_speed(bad, "km/h")
        assert exc_info.value.code == "non_finite"

    # Booleans, None, non-numeric strings, containers
    for bad in (True, False, None, "", "fast", [], {}):
        with pytest.raises(VssConversionError) as exc_info:
            convert_rpm(bad, "rpm")
        assert exc_info.value.code == "invalid_type"

    # Negative RPM rejected by default
    with pytest.raises(VssConversionError) as exc_info:
        convert_rpm(-10.0, "rpm")
    assert exc_info.value.code == "negative_not_allowed"

    # Negative speed rejected when allow_negative=False
    with pytest.raises(VssConversionError) as exc_info:
        convert_speed(-1.0, "km/h", allow_negative=False)
    assert exc_info.value.code == "negative_not_allowed"

    # Incompatible units across speed/RPM
    with pytest.raises(VssConversionError) as exc_info:
        convert_speed(1000, "rpm")
    assert exc_info.value.code == "unsupported_unit"

    with pytest.raises(VssConversionError) as exc_info:
        convert_rpm(80, "km/h")
    assert exc_info.value.code == "unsupported_unit"

    # Empty/non-string unit
    with pytest.raises(VssConversionError) as exc_info:
        convert_speed(10, "")
    assert exc_info.value.code == "invalid_unit"


def test_datatype_coercion_and_range_validation() -> None:
    assert coerce_vss_datatype(1500.4, "uint16") == 1500
    assert isinstance(coerce_vss_datatype(1500.4, "uint16"), int)

    # Overflow for uint16
    with pytest.raises(VssConversionError) as exc_info:
        coerce_vss_datatype(70000.0, "uint16")
    assert exc_info.value.code == "out_of_range"

    # Negative for uint16
    with pytest.raises(VssConversionError) as exc_info:
        coerce_vss_datatype(-1.0, "uint16")
    assert exc_info.value.code == "out_of_range"

    # Explicit min/max violation
    with pytest.raises(VssConversionError) as exc_info:
        convert_speed(400.0, "km/h", min_value=0.0, max_value=320.0)
    assert exc_info.value.code == "out_of_range"

    # Float32 overflow
    with pytest.raises(VssConversionError) as exc_info:
        coerce_vss_datatype(1e39, "float")
    assert exc_info.value.code == "out_of_range"

    # Unsupported datatype
    with pytest.raises(VssConversionError) as exc_info:
        coerce_vss_datatype(10.0, "boolean")
    assert exc_info.value.code == "unsupported_datatype"


def test_huge_int_and_unit_scaling_overflow_raise_vss_conversion_error() -> None:
    # Regression #1204: 10**400 must raise VssConversionError, never raw OverflowError
    with pytest.raises(VssConversionError) as exc_speed:
        convert_speed(10**400, "km/h")
    assert exc_speed.value.code == "out_of_range"

    with pytest.raises(VssConversionError) as exc_rpm:
        convert_rpm(10**400, "rpm")
    assert exc_rpm.value.code == "out_of_range"

    # Unit multiplication overflow (1e308 * 3.6 -> inf)
    with pytest.raises(VssConversionError) as exc_scale:
        convert_speed(1e308, "m/s", datatype="double")
    assert exc_scale.value.code == "out_of_range"

    with pytest.raises(VssConversionError) as exc_rpm_scale:
        convert_rpm(1e308, "rps", datatype="double")
    assert exc_rpm_scale.value.code == "out_of_range"
