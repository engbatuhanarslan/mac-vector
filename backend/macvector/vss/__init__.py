"""COVESA Vehicle Signal Specification (VSS) support for MacVector."""

from .loader import (
    SAMPLE_VSS_FILENAME,
    VSS_LICENSE,
    VSS_PINNED_COMMIT,
    VSS_PINNED_VERSION,
    VssCatalogSnapshot,
    VssModel,
    VssModelError,
    VssNode,
    VssNodeType,
    VssTreeNode,
    get_default_sample_vss_path,
    load_default_sample_vss,
    load_vss_dict,
    load_vss_file,
    load_vss_json,
)

__all__ = [
    "SAMPLE_VSS_FILENAME",
    "VSS_LICENSE",
    "VSS_PINNED_COMMIT",
    "VSS_PINNED_VERSION",
    "VssCatalogSnapshot",
    "VssModel",
    "VssModelError",
    "VssNode",
    "VssNodeType",
    "VssTreeNode",
    "get_default_sample_vss_path",
    "load_default_sample_vss",
    "load_vss_dict",
    "load_vss_file",
    "load_vss_json",
]
