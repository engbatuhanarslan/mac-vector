"""Minimal local COVESA VSS model loader and validator (#1202).

Loads official COVESA VSS JSON tree files (such as ``vss.json`` from release
``v6.1``), validates node structure, datatypes, and metadata, and exposes a
typed access interface for both backend modules and the UI layer.
"""

from __future__ import annotations

import json
import math
from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel, Field

VSS_PINNED_VERSION = "v6.1"
VSS_PINNED_COMMIT = "2817646d1808fc7c470c0432fc7f4ed685e5c9e3"
VSS_LICENSE = "MPL-2.0"
SAMPLE_VSS_FILENAME = "vss_v6.1_sample.json"

VssNodeType = Literal["branch", "sensor", "actuator", "attribute"]

VALID_NODE_TYPES: frozenset[str] = frozenset({"branch", "sensor", "actuator", "attribute"})
LEAF_NODE_TYPES: frozenset[str] = frozenset({"sensor", "actuator", "attribute"})

# Standard COVESA VSS scalar and array datatypes (v6.1)
VALID_SCALAR_DATATYPES: frozenset[str] = frozenset(
    {
        "int8",
        "uint8",
        "int16",
        "uint16",
        "int32",
        "uint32",
        "int64",
        "uint64",
        "float",
        "double",
        "boolean",
        "string",
    }
)
VALID_DATATYPES: frozenset[str] = VALID_SCALAR_DATATYPES | frozenset(
    f"{dt}[]" for dt in VALID_SCALAR_DATATYPES
)


class VssModelError(ValueError):
    """Raised when a VSS JSON payload or file is malformed or invalid."""


class VssNode(BaseModel):
    """Flat representation of a validated VSS branch or leaf signal node."""

    path: str
    name: str
    type: VssNodeType
    datatype: str | None = None
    unit: str | None = None
    description: str = ""
    min: float | int | None = None
    max: float | int | None = None
    allowed: list[Any] | None = None
    parent_path: str | None = None
    children_paths: list[str] = Field(default_factory=list)


class VssTreeNode(BaseModel):
    """Hierarchical tree node representation for UI tree views."""

    path: str
    name: str
    type: VssNodeType
    datatype: str | None = None
    unit: str | None = None
    description: str = ""
    children: list[VssTreeNode] = Field(default_factory=list)


class VssCatalogSnapshot(BaseModel):
    """Serializable snapshot of the loaded VSS model (or explicit empty state)."""

    loaded: bool = False
    version: str | None = None
    source: str | None = None
    license: str | None = None
    node_count: int = 0
    signal_count: int = 0
    roots: list[VssTreeNode] = Field(default_factory=list)
    signals: list[VssNode] = Field(default_factory=list)


def _is_finite_number(value: Any) -> bool:
    if not isinstance(value, (int, float)) or isinstance(value, bool):
        return False
    try:
        return math.isfinite(float(value))
    except OverflowError:
        return False


def _reject_nonfinite_json_constant(constant: str) -> Any:
    raise VssModelError(f"Malformed VSS JSON: non-finite constant {constant!r} is not allowed")


def _validate_segment_name(name: Any, parent_path: str | None) -> str:
    if not isinstance(name, str) or not name.strip():
        loc = parent_path or "<root>"
        raise VssModelError(f"Invalid empty VSS node name under '{loc}'")
    if "." in name or any(ch.isspace() for ch in name):
        raise VssModelError(
            f"Invalid VSS node name '{name}': segment names must not contain '.' or whitespace"
        )
    return name


def _parse_node(
    name: str,
    raw: Any,
    parent_path: str | None,
    nodes_by_path: dict[str, VssNode],
) -> VssTreeNode:
    clean_name = _validate_segment_name(name, parent_path)
    path = f"{parent_path}.{clean_name}" if parent_path else clean_name

    if not isinstance(raw, dict):
        raise VssModelError(f"VSS node '{path}' must be a JSON object")

    node_type = raw.get("type")
    if not isinstance(node_type, str) or node_type not in VALID_NODE_TYPES:
        raise VssModelError(
            f"VSS node '{path}' has missing or invalid type {node_type!r}; "
            f"expected one of {sorted(VALID_NODE_TYPES)}"
        )

    description = raw.get("description", "")
    if not isinstance(description, str):
        raise VssModelError(f"VSS node '{path}' has non-string description")

    unit = raw.get("unit")
    if unit is not None and (not isinstance(unit, str) or not unit.strip()):
        raise VssModelError(f"VSS node '{path}' has invalid unit {unit!r}")

    min_val = raw.get("min")
    max_val = raw.get("max")
    if min_val is not None and not _is_finite_number(min_val):
        raise VssModelError(f"VSS node '{path}' has non-numeric or non-finite min {min_val!r}")
    if max_val is not None and not _is_finite_number(max_val):
        raise VssModelError(f"VSS node '{path}' has non-numeric or non-finite max {max_val!r}")
    if min_val is not None and max_val is not None and min_val > max_val:
        raise VssModelError(f"VSS node '{path}' has min ({min_val}) > max ({max_val})")

    allowed = raw.get("allowed")
    if allowed is not None:
        if not isinstance(allowed, list):
            raise VssModelError(f"VSS node '{path}' has non-list 'allowed' constraint")
        for item in allowed:
            if isinstance(item, (int, float)) and not isinstance(item, bool) and not _is_finite_number(item):
                raise VssModelError(
                    f"VSS node '{path}' has non-finite numeric entry {item!r} in 'allowed'"
                )

    datatype: str | None = raw.get("datatype")
    children_raw = raw.get("children")

    if node_type == "branch":
        if datatype is not None:
            raise VssModelError(f"VSS branch '{path}' must not define a datatype")
        if children_raw is None:
            children_raw = {}
        if not isinstance(children_raw, dict):
            raise VssModelError(f"VSS branch '{path}' must have a JSON object for 'children'")

        child_trees: list[VssTreeNode] = []
        child_paths: list[str] = []
        # Register branch first to preserve pre-order traversal in nodes_by_path
        branch_node = VssNode(
            path=path,
            name=clean_name,
            type="branch",
            datatype=None,
            unit=None,
            description=description,
            parent_path=parent_path,
            children_paths=[],
        )
        nodes_by_path[path] = branch_node

        for child_name, child_raw in children_raw.items():
            child_tree = _parse_node(child_name, child_raw, path, nodes_by_path)
            child_trees.append(child_tree)
            child_paths.append(child_tree.path)

        branch_node.children_paths = child_paths
        return VssTreeNode(
            path=path,
            name=clean_name,
            type="branch",
            description=description,
            children=child_trees,
        )

    # Leaf node (sensor, actuator, attribute)
    if children_raw is not None:
        raise VssModelError(f"VSS {node_type} '{path}' must not define 'children'")
    if not isinstance(datatype, str) or datatype not in VALID_DATATYPES:
        raise VssModelError(
            f"VSS {node_type} '{path}' has missing or unsupported datatype {datatype!r}"
        )

    leaf_node = VssNode(
        path=path,
        name=clean_name,
        type=node_type,  # type: ignore[arg-type]
        datatype=datatype,
        unit=unit,
        description=description,
        min=min_val,
        max=max_val,
        allowed=allowed,
        parent_path=parent_path,
        children_paths=[],
    )
    nodes_by_path[path] = leaf_node
    return VssTreeNode(
        path=path,
        name=clean_name,
        type=node_type,  # type: ignore[arg-type]
        datatype=datatype,
        unit=unit,
        description=description,
        children=[],
    )


class VssModel:
    """In-memory validated COVESA VSS model with tree and path lookup access."""

    def __init__(
        self,
        *,
        loaded: bool,
        roots: list[VssTreeNode],
        nodes: dict[str, VssNode],
        version: str | None = None,
        source: str | None = None,
        license_name: str | None = None,
    ) -> None:
        self._loaded = loaded
        self._roots = roots
        self._nodes = nodes
        self.version = version
        self.source = source
        self.license = license_name

    @classmethod
    def empty(cls) -> VssModel:
        """Create an explicit unloaded/empty VSS model state."""
        return cls(loaded=False, roots=[], nodes={}, version=None, source=None, license_name=None)

    @property
    def is_empty(self) -> bool:
        return not self._loaded or len(self._nodes) == 0

    @property
    def loaded(self) -> bool:
        return self._loaded

    def has_path(self, path: str) -> bool:
        return path in self._nodes

    def get_node(self, path: str) -> VssNode | None:
        return self._nodes.get(path)

    def require_signal(self, path: str) -> VssNode:
        node = self._nodes.get(path)
        if node is None:
            raise KeyError(f"VSS path '{path}' not found in loaded model")
        if node.type == "branch":
            raise VssModelError(f"VSS path '{path}' is a branch, not a signal leaf")
        return node

    def list_nodes(self, node_type: VssNodeType | None = None) -> list[VssNode]:
        if node_type is None:
            return list(self._nodes.values())
        return [n for n in self._nodes.values() if n.type == node_type]

    def list_signals(self) -> list[VssNode]:
        return [n for n in self._nodes.values() if n.type in LEAF_NODE_TYPES]

    def search(self, query: str) -> list[VssNode]:
        q = query.strip().lower()
        if not q:
            return self.list_nodes()
        return [
            n
            for n in self._nodes.values()
            if q in n.path.lower()
            or q in n.description.lower()
            or q in (n.unit or "").lower()
        ]

    def to_tree(self) -> list[VssTreeNode]:
        return list(self._roots)

    def to_snapshot(self) -> VssCatalogSnapshot:
        signals = self.list_signals()
        return VssCatalogSnapshot(
            loaded=self._loaded,
            version=self.version,
            source=self.source,
            license=self.license,
            node_count=len(self._nodes),
            signal_count=len(signals),
            roots=self.to_tree(),
            signals=signals,
        )


def load_vss_dict(
    data: Any,
    *,
    version: str | None = None,
    source: str | None = None,
    license_name: str | None = None,
) -> VssModel:
    """Validate and load a VSS model from a parsed JSON dictionary."""
    if not isinstance(data, dict) or len(data) == 0:
        raise VssModelError("VSS root payload must be a non-empty JSON object")

    nodes_by_path: dict[str, VssNode] = {}
    roots: list[VssTreeNode] = []

    for root_name, root_raw in data.items():
        roots.append(_parse_node(root_name, root_raw, None, nodes_by_path))

    return VssModel(
        loaded=True,
        roots=roots,
        nodes=nodes_by_path,
        version=version,
        source=source,
        license_name=license_name,
    )


def load_vss_json(
    raw_json: str,
    *,
    version: str | None = None,
    source: str | None = None,
    license_name: str | None = None,
) -> VssModel:
    """Validate and load a VSS model from a JSON string."""
    if not isinstance(raw_json, str) or not raw_json.strip():
        raise VssModelError("VSS JSON input must be a non-empty string")
    try:
        parsed = json.loads(raw_json, parse_constant=_reject_nonfinite_json_constant)
    except json.JSONDecodeError as exc:
        raise VssModelError(f"Malformed VSS JSON: {exc.msg} (line {exc.lineno}, col {exc.colno})") from exc
    return load_vss_dict(parsed, version=version, source=source, license_name=license_name)


def load_vss_file(
    path: str | Path,
    *,
    version: str | None = None,
    license_name: str | None = None,
) -> VssModel:
    """Validate and load a VSS model from a local JSON file."""
    file_path = Path(path)
    if not file_path.exists() or not file_path.is_file():
        raise VssModelError(f"VSS model file not found: {file_path}")
    try:
        content = file_path.read_text(encoding="utf-8")
    except OSError as exc:
        raise VssModelError(f"Failed to read VSS model file '{file_path}': {exc}") from exc
    return load_vss_json(
        content,
        version=version,
        source=file_path.name,
        license_name=license_name,
    )


def get_default_sample_vss_path() -> Path:
    """Return the path to the bundled COVESA VSS v6.1 sample JSON file."""
    return Path(__file__).resolve().parent / "data" / SAMPLE_VSS_FILENAME


def load_default_sample_vss() -> VssModel:
    """Load the bundled COVESA VSS v6.1 sample catalog."""
    return load_vss_file(
        get_default_sample_vss_path(),
        version=VSS_PINNED_VERSION,
        license_name=VSS_LICENSE,
    )
