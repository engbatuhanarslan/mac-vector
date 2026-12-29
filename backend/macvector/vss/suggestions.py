"""Name- and unit-compatible DBC-to-VSS mapping suggestions (#1208).

Generates ranked, explainable mapping candidates between loaded DBC signals and
validated COVESA VSS leaf signals. Explicitly flags ambiguous matches (both
one-signal-to-many-VSS-paths and many-signals-to-one-VSS-path) and NEVER
silently auto-applies any mapping.
"""

from __future__ import annotations

import re
from typing import Literal, Sequence

from pydantic import BaseModel, Field

from ..dbc.engine import DbcEngine
from .converter import _RPM_TO_RPM, _SPEED_TO_KMH
from .loader import VssModel, VssNode
from .mapper import DbcVssMapping, VssMappingError

# Unit families used to determine strict unit compatibility between DBC and VSS signals.
_UNIT_FAMILIES: dict[str, frozenset[str]] = {
    "velocity": frozenset(_SPEED_TO_KMH.keys()),
    "rotational_speed": frozenset(_RPM_TO_RPM.keys()),
    "temperature": frozenset({"c", "degc", "°c", "celsius", "k", "kelvin", "f", "degf", "°f"}),
    "pressure": frozenset({"pa", "kpa", "mpa", "bar", "mbar", "psi"}),
    "percentage": frozenset({"%", "percent", "pct", "ratio"}),
    "voltage": frozenset({"v", "mv", "kv", "volt", "volts"}),
    "current": frozenset({"a", "ma", "amp", "amps"}),
    "power": frozenset({"w", "kw", "mw"}),
    "torque": frozenset({"nm", "n*m", "n-m"}),
    "mass": frozenset({"kg", "g", "lb", "lbs"}),
}

_UNIT_TO_FAMILY: dict[str, str] = {
    unit: family for family, units in _UNIT_FAMILIES.items() for unit in units
}

# Canonical unit aliases that represent the exact same physical unit without scaling
_CANONICAL_UNIT_ALIASES: dict[str, str] = {
    "km/h": "km/h",
    "kmh": "km/h",
    "kph": "km/h",
    "km/hr": "km/h",
    "m/s": "m/s",
    "mps": "m/s",
    "m/sec": "m/s",
    "mph": "mph",
    "mi/h": "mph",
    "rpm": "rpm",
    "rev/min": "rpm",
    "r/min": "rpm",
    "1/min": "rpm",
    "rps": "rps",
    "rev/s": "rps",
    "r/s": "rps",
    "hz": "rps",
    "1/s": "rps",
    "rad/s": "rad/s",
    "rad/sec": "rad/s",
    "degc": "celsius",
    "°c": "celsius",
    "c": "celsius",
    "celsius": "celsius",
    "%": "percent",
    "pct": "percent",
    "percent": "percent",
}

_TOKEN_SYNONYMS: dict[str, str] = {
    "veh": "vehicle",
    "spd": "speed",
    "vel": "speed",
    "velocity": "speed",
    "eng": "engine",
    "ice": "engine",
    "temp": "temperature",
    "pct": "percent",
    "trans": "transmission",
    "press": "pressure",
    "pwr": "power",
    "curr": "current",
    "volt": "voltage",
}

# Known SAE J1939 SPN hints (only used as a scoring boost when unit is already compatible)
_KNOWN_J1939_SPN_HINTS: dict[int, str] = {
    84: "Vehicle.Speed",
    190: "Vehicle.Powertrain.CombustionEngine.Speed",
}

_STOP_TOKENS = frozenset({"at", "of", "the", "in", "by", "from", "to", "based", "actual"})

_CAMEL_BOUNDARY_RE = re.compile(r"([a-z0-9])([A-Z])|([A-Z]+)([A-Z][a-z])")
_NON_ALNUM_RE = re.compile(r"[^a-zA-Z0-9]+")


def normalize_unit_key(unit: str | None) -> str:
    if not unit or not isinstance(unit, str):
        return ""
    return unit.strip().lower()


def get_unit_family(unit: str | None) -> str | None:
    key = normalize_unit_key(unit)
    if not key:
        return None
    return _UNIT_TO_FAMILY.get(key)


def check_unit_compatibility(
    dbc_unit: str | None,
    vss_unit: str | None,
) -> Literal["exact", "convertible", "incompatible"]:
    """Classify unit compatibility between a DBC signal unit and a VSS node unit."""
    d_key = normalize_unit_key(dbc_unit)
    v_key = normalize_unit_key(vss_unit)

    if not v_key:
        return "exact" if not d_key else "incompatible"
    if not d_key:
        return "incompatible"

    d_canon = _CANONICAL_UNIT_ALIASES.get(d_key, d_key)
    v_canon = _CANONICAL_UNIT_ALIASES.get(v_key, v_key)
    if d_canon == v_canon:
        return "exact"

    d_fam = _UNIT_TO_FAMILY.get(d_key)
    v_fam = _UNIT_TO_FAMILY.get(v_key)
    if d_fam is not None and d_fam == v_fam:
        return "convertible"

    return "incompatible"


def tokenize_identifier(text: str) -> list[str]:
    """Split camelCase, PascalCase, snake_case, and dotted paths into normalized tokens."""
    expanded = _CAMEL_BOUNDARY_RE.sub(
        lambda m: f"{m.group(1) or m.group(3)} {m.group(2) or m.group(4)}",
        text,
    )
    raw_tokens = [tok.lower() for tok in _NON_ALNUM_RE.split(expanded) if tok]
    normalized: list[str] = []
    for tok in raw_tokens:
        mapped = _TOKEN_SYNONYMS.get(tok, tok)
        if mapped not in _STOP_TOKENS:
            normalized.append(mapped)
    return normalized


class DbcSignalDescriptor(BaseModel):
    """Lightweight description of a DBC signal used as input to the suggestion engine."""

    dbc_id: str | None = None
    dbc_message: str = Field(..., min_length=1)
    dbc_signal: str = Field(..., min_length=1)
    unit: str = ""
    spn: int | None = None
    comment: str = ""


class MappingSuggestion(BaseModel):
    """A read-only candidate DBC-to-VSS mapping suggestion requiring explicit user approval."""

    dbc_id: str | None = None
    dbc_message: str
    dbc_signal: str
    source_unit: str
    vss_path: str
    vss_unit: str | None = None
    vss_datatype: str | None = None
    score: float = Field(..., ge=0.0, le=1.0)
    unit_compatibility: Literal["exact", "convertible"]
    matched_tokens: list[str] = Field(default_factory=list)
    reasons: list[str] = Field(default_factory=list)
    ambiguous: bool = False
    ambiguity_reason: Literal["none", "multiple_vss_targets", "multiple_dbc_sources", "both"] = "none"
    competing_vss_paths: list[str] = Field(default_factory=list)
    competing_dbc_signals: list[str] = Field(default_factory=list)
    already_mapped: bool = False
    auto_applied: Literal[False] = False
    requires_confirmation: Literal[True] = True
    status: Literal["pending"] = "pending"

    def to_mapping(self) -> DbcVssMapping:
        """Convert this suggestion into an explicit ``DbcVssMapping`` after user approval."""
        return DbcVssMapping(
            dbc_message=self.dbc_message,
            dbc_signal=self.dbc_signal,
            vss_path=self.vss_path,
            source_unit=self.source_unit or None,
            description=f"Approved suggestion ({self.unit_compatibility} unit match, score {self.score:.2f})",
        )


class MappingSuggestionReport(BaseModel):
    """Structured read-only suggestion report with explicit ambiguity metadata."""

    suggestions: list[MappingSuggestion] = Field(default_factory=list)
    ambiguous_vss_paths: list[str] = Field(default_factory=list)
    ambiguous_dbc_signals: list[str] = Field(default_factory=list)
    auto_applied: Literal[False] = False
    requires_confirmation: Literal[True] = True


def _score_candidate(
    sig: DbcSignalDescriptor,
    node: VssNode,
    unit_compat: Literal["exact", "convertible"],
) -> tuple[float, list[str], list[str]]:
    """Compute a deterministic [0, 1] compatibility score and human-readable reasons."""
    sig_tokens = tokenize_identifier(sig.dbc_signal)
    # Treat "rpm" in rotational-speed signal names (e.g. MotorRPM) as implying "speed"
    sig_token_set = set(sig_tokens)
    if "rpm" in sig_token_set and get_unit_family(sig.unit) == "rotational_speed":
        sig_token_set.add("speed")

    vss_path_tokens = tokenize_identifier(node.path)
    vss_leaf_tokens = tokenize_identifier(node.name)
    vss_path_set = set(vss_path_tokens)
    vss_leaf_set = set(vss_leaf_tokens)

    matched = sorted(sig_token_set & vss_path_set)
    leaf_matched = sorted(sig_token_set & vss_leaf_set)

    if not matched:
        return 0.0, [], []

    # Leaf token overlap (e.g. "speed") + path context overlap (e.g. "vehicle", "engine")
    leaf_recall = len(leaf_matched) / max(len(vss_leaf_set), 1)
    path_precision = len(matched) / max(len(sig_token_set), 1)
    path_recall = len(matched) / max(len(vss_path_set), 1)

    # Extra domain qualifiers on the DBC signal that are not in the VSS path reduce specificity
    extra_sig_tokens = sig_token_set - vss_path_set
    # Exclude "rpm" if it was only a unit suffix
    extra_non_unit = extra_sig_tokens - {"rpm", "kmh", "kph", "mph", "mps"}

    name_score = (0.45 * leaf_recall) + (0.35 * path_precision) + (0.20 * path_recall)
    if extra_non_unit:
        name_score = max(0.0, name_score - min(0.25, 0.08 * len(extra_non_unit)))

    unit_score = 1.0 if unit_compat == "exact" else 0.85
    score = (0.70 * name_score) + (0.30 * unit_score)

    reasons: list[str] = [
        f"unit {unit_compat}: '{sig.unit}' -> '{node.unit}'",
        f"name tokens matched: {', '.join(matched)}",
    ]

    if sig.spn is not None and _KNOWN_J1939_SPN_HINTS.get(sig.spn) == node.path:
        score = min(1.0, score + 0.15)
        reasons.append(f"J1939 SPN {sig.spn} matches canonical VSS path")

    return round(min(max(score, 0.0), 1.0), 4), matched, reasons


def extract_dbc_signal_descriptors(
    dbc_engine: DbcEngine,
    dbc_ids: Sequence[str] | None = None,
) -> list[DbcSignalDescriptor]:
    """Read-only extraction of signal metadata from loaded DBC databases."""
    descriptors: list[DbcSignalDescriptor] = []
    target_ids = list(dbc_ids) if dbc_ids is not None else [db["dbc_id"] for db in dbc_engine.list_databases()]

    for dbc_id in target_ids:
        loaded = dbc_engine.get_loaded(dbc_id)
        if loaded is None:
            continue
        for msg in loaded.db.messages:
            for sig in msg.signals:
                spn = dbc_engine._extract_signal_spn(sig)
                descriptors.append(
                    DbcSignalDescriptor(
                        dbc_id=dbc_id,
                        dbc_message=msg.name,
                        dbc_signal=sig.name,
                        unit=(sig.unit or "").strip(),
                        spn=spn,
                        comment=(sig.comment or "").strip(),
                    )
                )
    return descriptors


def suggest_mappings(
    vss_model: VssModel,
    dbc_signals: Sequence[DbcSignalDescriptor],
    *,
    existing_mappings: Sequence[DbcVssMapping] | None = None,
    min_score: float = 0.45,
    ambiguity_margin: float = 0.12,
    max_per_signal: int = 3,
) -> MappingSuggestionReport:
    """Produce read-only name- and unit-compatible DBC-to-VSS mapping suggestions.

    Never modifies ``vss_model``, any mapper, or ``existing_mappings``.
    """
    if vss_model.is_empty:
        raise VssMappingError("Cannot generate mapping suggestions with an empty VSS model")

    vss_signals = vss_model.list_signals()
    existing_keys = {
        (m.dbc_message, m.dbc_signal, m.vss_path) for m in (existing_mappings or ())
    }

    raw_suggestions: list[MappingSuggestion] = []

    for sig in dbc_signals:
        per_signal: list[MappingSuggestion] = []
        for node in vss_signals:
            unit_compat = check_unit_compatibility(sig.unit, node.unit)
            if unit_compat == "incompatible":
                continue

            score, matched_tokens, reasons = _score_candidate(sig, node, unit_compat)
            if score < min_score:
                continue

            per_signal.append(
                MappingSuggestion(
                    dbc_id=sig.dbc_id,
                    dbc_message=sig.dbc_message,
                    dbc_signal=sig.dbc_signal,
                    source_unit=sig.unit,
                    vss_path=node.path,
                    vss_unit=node.unit,
                    vss_datatype=node.datatype,
                    score=score,
                    unit_compatibility=unit_compat,
                    matched_tokens=matched_tokens,
                    reasons=reasons,
                    already_mapped=(sig.dbc_message, sig.dbc_signal, node.path) in existing_keys,
                )
            )

        per_signal.sort(key=lambda item: (-item.score, item.vss_path))
        per_signal = per_signal[:max_per_signal]
        raw_suggestions.extend(per_signal)

    # 1. Detect per-signal ambiguity (1 DBC signal -> >=2 competing VSS paths within margin)
    by_dbc_key: dict[tuple[str, str], list[MappingSuggestion]] = {}
    for item in raw_suggestions:
        by_dbc_key.setdefault((item.dbc_message, item.dbc_signal), []).append(item)

    ambiguous_dbc_set: set[str] = set()
    multi_target_keys: set[tuple[str, str, str]] = set()
    for (msg_name, sig_name), items in by_dbc_key.items():
        if len(items) < 2:
            continue
        top_score = max(i.score for i in items)
        competing = [i for i in items if (top_score - i.score) <= ambiguity_margin]
        if len(competing) >= 2:
            ambiguous_dbc_set.add(f"{msg_name}.{sig_name}")
            competing_paths = sorted({i.vss_path for i in competing})
            for item in competing:
                multi_target_keys.add((item.dbc_message, item.dbc_signal, item.vss_path))
                item.competing_vss_paths = [p for p in competing_paths if p != item.vss_path]

    # 2. Detect per-VSS-target ambiguity (>=2 competing DBC signals -> same VSS path within margin)
    by_vss_path: dict[str, list[MappingSuggestion]] = {}
    for item in raw_suggestions:
        by_vss_path.setdefault(item.vss_path, []).append(item)

    ambiguous_vss_set: set[str] = set()
    multi_source_keys: set[tuple[str, str, str]] = set()
    for vss_path, items in by_vss_path.items():
        if len(items) < 2:
            continue
        top_score = max(i.score for i in items)
        competing = [i for i in items if (top_score - i.score) <= ambiguity_margin]
        if len(competing) >= 2:
            ambiguous_vss_set.add(vss_path)
            competing_labels = sorted({f"{i.dbc_message}.{i.dbc_signal}" for i in competing})
            for item in competing:
                multi_source_keys.add((item.dbc_message, item.dbc_signal, item.vss_path))
                own_label = f"{item.dbc_message}.{item.dbc_signal}"
                item.competing_dbc_signals = [lbl for lbl in competing_labels if lbl != own_label]

    # 3. Apply explicit ambiguity flags without dropping or auto-applying any candidate
    for item in raw_suggestions:
        key = (item.dbc_message, item.dbc_signal, item.vss_path)
        has_multi_target = key in multi_target_keys
        has_multi_source = key in multi_source_keys
        if has_multi_target and has_multi_source:
            item.ambiguous = True
            item.ambiguity_reason = "both"
        elif has_multi_target:
            item.ambiguous = True
            item.ambiguity_reason = "multiple_vss_targets"
        elif has_multi_source:
            item.ambiguous = True
            item.ambiguity_reason = "multiple_dbc_sources"
        else:
            item.ambiguous = False
            item.ambiguity_reason = "none"

    raw_suggestions.sort(
        key=lambda item: (
            -item.score,
            item.ambiguous,
            item.vss_path,
            item.dbc_message,
            item.dbc_signal,
        )
    )

    return MappingSuggestionReport(
        suggestions=raw_suggestions,
        ambiguous_vss_paths=sorted(ambiguous_vss_set),
        ambiguous_dbc_signals=sorted(ambiguous_dbc_set),
        auto_applied=False,
        requires_confirmation=True,
    )


def suggest_mappings_from_dbc_engine(
    vss_model: VssModel,
    dbc_engine: DbcEngine,
    *,
    dbc_ids: Sequence[str] | None = None,
    existing_mappings: Sequence[DbcVssMapping] | None = None,
    min_score: float = 0.45,
    ambiguity_margin: float = 0.12,
    max_per_signal: int = 3,
) -> MappingSuggestionReport:
    """Convenience wrapper that extracts signal metadata from ``dbc_engine`` and suggests VSS mappings."""
    descriptors = extract_dbc_signal_descriptors(dbc_engine, dbc_ids=dbc_ids)
    return suggest_mappings(
        vss_model,
        descriptors,
        existing_mappings=existing_mappings,
        min_score=min_score,
        ambiguity_margin=ambiguity_margin,
        max_per_signal=max_per_signal,
    )
