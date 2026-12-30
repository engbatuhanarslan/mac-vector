"""Exercise decoder startup without requiring a native installation."""

import builtins
import runpy
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from macvector.j1939 import decoder


def startup(monkeypatch, flag, module):
    if flag is None:
        monkeypatch.delenv("MACVECTOR_USE_RUST", raising=False)
    else:
        monkeypatch.setenv("MACVECTOR_USE_RUST", flag)
    native_import = Mock(side_effect=module if isinstance(module, Exception) else None,
                         return_value=module)
    original_import = builtins.__import__

    def import_module(name, *args, **kwargs):
        if name == "macvector_rust_core":
            return native_import()
        return original_import(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", import_module)
    # Isolate module globals from other tests and existing DBC engine imports.
    namespace = runpy.run_path(decoder.__file__, run_name="macvector.j1939._test_decoder")
    return namespace["extract_pgn_from_dbc_frame_id"], native_import


@pytest.mark.parametrize("flag", [None, "0", "true", " 1"])
def test_disabled_never_imports(monkeypatch, flag):
    extract, imports = startup(monkeypatch, flag, SimpleNamespace())
    monkeypatch.setenv("MACVECTOR_USE_RUST", "1")
    assert extract(0x98EFABFF) == 0xEF00
    imports.assert_not_called()


@pytest.mark.parametrize("module", [
    ModuleNotFoundError(), OSError(), RuntimeError(), SimpleNamespace(),
    SimpleNamespace(extract_pgn=42),
])
def test_unavailable_extension(monkeypatch, module):
    extract, imports = startup(monkeypatch, "1", module)
    assert extract(0x9BF0ABFF) == 0x3F0AB
    imports.assert_called_once()


@pytest.mark.parametrize("result", [RuntimeError(), None, True, 1.0, -1, 0x40000, 2])
def test_failed_extension_disables_future_calls(monkeypatch, result):
    native = Mock(return_value=result)
    if isinstance(result, Exception):
        native.side_effect = result
    extract, _ = startup(monkeypatch, "1", SimpleNamespace(extract_pgn=native))
    assert extract(0x18EFABFF) == 0xEF00
    assert extract(0x1BF0ABFF) == 0x3F0AB
    native.assert_called_once_with(0x18EFABFF)


def test_enabled_masks_and_matches_python(monkeypatch):
    native = Mock()
    extract, imports = startup(monkeypatch, "1", SimpleNamespace(extract_pgn=native))
    monkeypatch.delenv("MACVECTOR_USE_RUST")
    monkeypatch.setitem(extract.__globals__, "decode_j1939_id", Mock(side_effect=AssertionError))
    for pages in range(4):
        for pf in range(256):
            can_id = 0x1C00AB12 | (pages << 24) | (pf << 16)
            expected = decoder.decode_j1939_id(can_id).pgn
            native.return_value = expected
            assert extract(0xE0000000 | can_id) == expected
            native.assert_called_with(can_id)
    imports.assert_called_once()
