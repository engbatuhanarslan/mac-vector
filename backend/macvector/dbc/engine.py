"""CANdb++ Equivalent DBC Engine powered by cantools.

Supports:
- Loading multiple .dbc files from disk or string content
- Binding one or multiple DBCs to CAN channels
- Standard 11-bit, Extended 29-bit, CAN FD, and SAE J1939 PGN-based message lookup & SPN decoding
- Vector CANdb++ 8x8 (and N x 8) bit-layout matrix calculation for Intel (little_endian) & Motorola (big_endian)
- Inspecting & editing Nodes, Messages, Signals, Value Tables (Enums), Attributes, Comments, and Multiplexing
- Multiplex-aware bit-overlap validation and clean .dbc export via cantools
"""

from __future__ import annotations

from collections import OrderedDict
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
import uuid

import cantools
from cantools.database.can import Database, Message, Signal
from cantools.database.conversion import (
    BaseConversion,
    IdentityConversion,
    LinearConversion,
    LinearIntegerConversion,
    NamedSignalConversion,
)

from ..j1939 import decoder as j1939
from ..models import DecodedSignalValue, SignalUpdatePayload


def compute_signal_bits(start_bit: int, length: int, byte_order: str, max_bytes: int = 64) -> list[int]:
    """Compute ordered list of DBC bit indices from MSB->LSB or LSB->MSB for a signal.

    - Intel (little_endian): start_bit is LSB; bits are [start_bit, start_bit+1, ..., start_bit+length-1].
    - Motorola (big_endian): start_bit is MSB; descends within current byte to bit 0, then jumps to bit 7 of next byte.
    """
    max_bit = max_bytes * 8
    bits: list[int] = []
    if byte_order == "little_endian":
        for offset in range(length):
            b = start_bit + offset
            if b < 0 or b >= max_bit:
                raise ValueError(f"Intel signal bit {b} out of message bounds (0..{max_bit - 1})")
            bits.append(b)
    else:
        curr = start_bit
        for _ in range(length):
            if curr < 0 or curr >= max_bit:
                raise ValueError(f"Motorola signal bit {curr} out of message bounds (0..{max_bit - 1})")
            bits.append(curr)
            if (curr % 8) == 0:
                curr = ((curr // 8) + 1) * 8 + 7
            else:
                curr -= 1
    return bits


def build_bit_matrix(message: Message) -> dict[str, Any]:
    """Build a Vector CANdb++ N x 8 byte/bit matrix representation for a message."""
    num_bytes = max(8, message.length)
    # Only render up to 64 bytes in matrix view
    display_bytes = min(num_bytes, 64)
    cells: list[list[list[dict[str, Any]]]] = [
        [[] for _ in range(8)] for _ in range(display_bytes)
    ]
    signal_spans: list[dict[str, Any]] = []

    palette = [
        "#38bdf8",
        "#34d399",
        "#fbbf24",
        "#f87171",
        "#2dd4bf",
        "#fb923c",
        "#60a5fa",
        "#a3e635",
    ]

    for idx, sig in enumerate(message.signals):
        color = palette[idx % len(palette)]
        try:
            bits = compute_signal_bits(sig.start, sig.length, sig.byte_order, max_bytes=num_bytes)
        except ValueError:
            bits = []
        lsb = bits[0] if sig.byte_order == "little_endian" and bits else (bits[-1] if bits else sig.start)
        msb = bits[-1] if sig.byte_order == "little_endian" and bits else (bits[0] if bits else sig.start)

        mux_tag = "M" if sig.is_multiplexer else (
            f"m{','.join(str(x) for x in sig.multiplexer_ids)}" if sig.multiplexer_ids else None
        )

        signal_spans.append(
            {
                "name": sig.name,
                "color": color,
                "byte_order": sig.byte_order,
                "start_bit": sig.start,
                "length": sig.length,
                "msb": msb,
                "lsb": lsb,
                "bits": bits,
                "mux": mux_tag,
            }
        )

        for b in bits:
            byte_idx = b // 8
            bit_in_byte = b % 8  # 0..7
            if 0 <= byte_idx < display_bytes:
                cells[byte_idx][bit_in_byte].append(
                    {
                        "signal": sig.name,
                        "color": color,
                        "is_msb": b == msb,
                        "is_lsb": b == lsb,
                        "mux": mux_tag,
                    }
                )

    return {
        "num_bytes": display_bytes,
        "total_bytes": num_bytes,
        "cells": cells,
        "signals": signal_spans,
    }


def _compile_decoder(msg: Message) -> Any:
    core = j1939._rust_core
    if core is None or msg.is_container or msg.is_multiplexed():
        return None
    schema = []
    names = set()
    occupied: set[int] = set()
    for sig in msg.signals:
        if (
            sig.is_float or sig.multiplexer_signal is not None or sig.multiplexer_ids
            or type(sig.conversion) not in (
                IdentityConversion, LinearConversion, LinearIntegerConversion, NamedSignalConversion
            )
            or sig.name in names or sig.byte_order not in ("little_endian", "big_endian")
            or not 1 <= sig.length <= 64
        ):
            return None
        # strict=False admits overlaps. Their decoding varies across cantools versions.
        bits = compute_signal_bits(sig.start, sig.length, sig.byte_order, msg.length)
        if not occupied.isdisjoint(bits):
            return None
        occupied.update(bits)
        names.add(sig.name)
        # NamedSignalConversion also delegates numeric conversion to this factory.
        # Integral factors such as (2.0, 0.0) must produce Python ints.
        numeric = BaseConversion.factory(scale=sig.scale, offset=sig.offset)
        # An oversized Python int could otherwise be accepted as a lossy f64.
        for factor in (numeric.scale, numeric.offset):
            if type(factor) is int and not -(1 << 63) <= factor < (1 << 63):
                return None
        choices = {key: str(value) for key, value in (sig.choices or {}).items()}
        schema.append((
            sig.start, sig.length, sig.byte_order == "little_endian", sig.is_signed,
            numeric.scale, numeric.offset, choices,
        ))
    return core.DbcDecoder(msg.length, schema)


@dataclass
class LoadedDbc:
    dbc_id: str
    filename: str
    db: Database
    source_path: str | None = None
    pgn_index: dict[int, Message] = field(default_factory=dict)
    frame_index: dict[int, Message] = field(default_factory=dict)
    _rust_decoders: dict[Message, Any] = field(default_factory=dict, init=False, repr=False)

    def rebuild_indices(self) -> None:
        self._rust_decoders.clear()
        self.pgn_index.clear()
        self.frame_index.clear()
        for msg in self.db.messages:
            self.frame_index[msg.frame_id] = msg
            try:
                decoder = _compile_decoder(msg)
            except Exception:
                # One unsupported layout or an older extension must not block DBC loading.
                decoder = None
            if decoder is not None:
                self._rust_decoders[msg] = decoder
            if msg.is_extended_frame or msg.protocol == "j1939":
                pgn = j1939.extract_pgn_from_dbc_frame_id(msg.frame_id)
                self.pgn_index[pgn] = msg


class DbcEngine:
    """Manages loaded DBC databases, channel bindings, decoding, encoding, and CANdb++ editing."""

    def __init__(self) -> None:
        self._databases: OrderedDict[str, LoadedDbc] = OrderedDict()

    def list_databases(self) -> list[dict[str, Any]]:
        result: list[dict[str, Any]] = []
        for item in self._databases.values():
            total_signals = sum(len(m.signals) for m in item.db.messages)
            result.append(
                {
                    "dbc_id": item.dbc_id,
                    "filename": item.filename,
                    "version": item.db.version or "",
                    "node_count": len(item.db.nodes),
                    "message_count": len(item.db.messages),
                    "signal_count": total_signals,
                    "comment": getattr(item.db, "comment", None) or "",
                }
            )
        return result

    def get_loaded(self, dbc_id: str) -> LoadedDbc | None:
        return self._databases.get(dbc_id)

    def load_dbc_file(self, path: str | Path, dbc_id: str | None = None) -> LoadedDbc:
        p = Path(path)
        content = p.read_text(encoding="utf-8", errors="replace")
        return self.load_dbc_string(content=content, filename=p.name, dbc_id=dbc_id, source_path=str(p))

    def load_dbc_string(
        self,
        content: str,
        filename: str,
        dbc_id: str | None = None,
        source_path: str | None = None,
    ) -> LoadedDbc:
        db = cantools.database.load_string(content, database_format="dbc", strict=False)
        assert isinstance(db, Database)
        resolved_id = dbc_id or self._find_id_by_filename(filename) or f"dbc_{uuid.uuid4().hex[:8]}"
        loaded = LoadedDbc(
            dbc_id=resolved_id,
            filename=filename,
            db=db,
            source_path=source_path,
        )
        loaded.rebuild_indices()
        self._databases[resolved_id] = loaded
        return loaded

    def _find_id_by_filename(self, filename: str) -> str | None:
        for dbc_id, item in self._databases.items():
            if item.filename == filename:
                return dbc_id
        return None

    def remove_database(self, dbc_id: str) -> bool:
        return self._databases.pop(dbc_id, None) is not None

    def snapshot(self) -> "DbcEngine":
        """Create an isolated shallow snapshot of loaded databases for offline worker threads."""
        clone = DbcEngine()
        clone._databases = OrderedDict(self._databases)
        return clone

    def get_message_length(
        self,
        dbc_ids: list[str] | None,
        arbitration_id: int,
        is_extended: bool,
        pgn: int | None = None,
    ) -> int | None:
        search_ids = list(self._databases.keys()) if dbc_ids is None else dbc_ids
        for dbc_id in search_ids:
            loaded = self._databases.get(dbc_id)
            if loaded is None:
                continue
            msg = loaded.frame_index.get(arbitration_id)
            if msg is None and is_extended and pgn is not None:
                msg = loaded.pgn_index.get(pgn)
            if msg is not None:
                return int(msg.length)
        return None

    def decode_frame(
        self,
        dbc_ids: list[str] | None,
        arbitration_id: int,
        data: bytes,
        is_extended: bool,
        pgn: int | None = None,
    ) -> tuple[str | None, str | None, dict[str, DecodedSignalValue]]:
        """Decode a CAN or J1939 frame against bound DBC databases."""
        search_ids = list(self._databases.keys()) if dbc_ids is None else dbc_ids
        for dbc_id in search_ids:
            loaded = self._databases.get(dbc_id)
            if loaded is None:
                continue
            msg = loaded.frame_index.get(arbitration_id)
            if msg is None and is_extended and pgn is not None:
                msg = loaded.pgn_index.get(pgn)
            if msg is None:
                continue

            sender = msg.senders[0] if msg.senders else None
            # Pad payload if short so partial/simulated frames still decode cleanly
            payload = data if len(data) >= msg.length else data.ljust(msg.length, b"\x00")
            decoder = loaded._rust_decoders.get(msg)
            if decoder is not None:
                try:
                    values = decoder.decode(bytes(payload))
                    if len(values) != len(msg.signals):
                        raise ValueError("native signal count mismatch")
                    signals_out = {}
                    for sig, (value, label) in zip(msg.signals, values):
                        if type(value) not in (int, float) or (label is not None and type(label) is not str):
                            raise ValueError("invalid native signal")
                        signals_out[sig.name] = self._signal_value(sig, value, label)
                    return msg.name, sender, signals_out
                except Exception:
                    loaded._rust_decoders.pop(msg, None)

            try:
                decoded_phys = msg.decode(payload, decode_choices=False, allow_truncated=True)
                decoded_labels = msg.decode(payload, decode_choices=True, allow_truncated=True)
            except Exception:
                continue

            sig_map = {s.name: s for s in msg.signals}
            signals_out = {}
            if isinstance(decoded_phys, dict) and isinstance(decoded_labels, dict):
                for name, value in decoded_phys.items():
                    raw_label = decoded_labels.get(name)
                    label = str(raw_label) if isinstance(raw_label, str) or hasattr(raw_label, "name") else None
                    signals_out[name] = self._signal_value(sig_map.get(name), value, label)
            return msg.name, sender, signals_out

        return None, None, {}

    def _signal_value(self, sig: Signal | None, value: Any, label: str | None) -> DecodedSignalValue:
        clean: int | float | str
        if isinstance(value, float):
            clean = round(value, 4)
        elif isinstance(value, int):
            clean = int(value)
        else:
            clean = str(value)
        return DecodedSignalValue(
            raw=clean, value=clean, unit=(sig.unit or "") if sig else "",
            label=label, spn=self._extract_signal_spn(sig) if sig else None,
        )

    def encode_frame(
        self,
        dbc_id: str | None,
        arbitration_id: int,
        signal_values: dict[str, float | int | str],
    ) -> tuple[bytes, Message]:
        """Encode physical signal values into raw CAN payload bytes using cantools."""
        candidates = [self._databases[dbc_id]] if (dbc_id and dbc_id in self._databases) else list(self._databases.values())
        for loaded in candidates:
            msg = loaded.frame_index.get(arbitration_id)
            if msg is None:
                pgn = j1939.extract_pgn_from_dbc_frame_id(arbitration_id)
                msg = loaded.pgn_index.get(pgn)
            if msg is None:
                continue

            # Populate defaults for any unspecified signals so cantools.encode succeeds
            encode_input: dict[str, Any] = {}
            for sig in msg.signals:
                if sig.name in signal_values:
                    val = signal_values[sig.name]
                    if isinstance(val, str):
                        try:
                            val = float(val) if "." in val else int(val)
                        except ValueError:
                            pass
                    encode_input[sig.name] = val
                else:
                    default_val = sig.initial if sig.initial is not None else (sig.minimum if sig.minimum is not None else 0)
                    if sig.minimum is not None and default_val < sig.minimum:
                        default_val = sig.minimum
                    if sig.maximum is not None and default_val > sig.maximum:
                        default_val = sig.maximum
                    encode_input[sig.name] = default_val

            encoded = msg.encode(encode_input, strict=False)
            return encoded, msg

        raise KeyError(f"Message 0x{arbitration_id:X} not found in loaded DBC databases")

    @staticmethod
    def _extract_signal_spn(sig: Signal | None) -> int | None:
        if sig is None:
            return None
        if sig.spn is not None:
            return int(sig.spn)
        if sig.dbc and sig.dbc.attributes and "SPN" in sig.dbc.attributes:
            try:
                return int(sig.dbc.attributes["SPN"].value)
            except Exception:
                return None
        return None

    def serialize_database_detail(self, dbc_id: str) -> dict[str, Any]:
        """Return full Vector CANdb++ schema (Nodes, Messages, Signals, Value Tables, Attributes, Comments, 8x8 Matrices)."""
        loaded = self._databases.get(dbc_id)
        if loaded is None:
            raise KeyError(f"Unknown DBC ID: {dbc_id}")

        db = loaded.db
        nodes = [
            {
                "name": n.name,
                "comment": n.comment or "",
                "attributes": {
                    k: str(v.value) for k, v in (n.dbc.attributes.items() if (n.dbc and n.dbc.attributes) else [])
                },
            }
            for n in db.nodes
        ]

        value_tables: list[dict[str, Any]] = []
        if db.dbc and db.dbc.value_tables:
            for vt_name, choices in db.dbc.value_tables.items():
                value_tables.append(
                    {
                        "name": vt_name,
                        "choices": {int(k): str(v) for k, v in choices.items()},
                    }
                )

        db_attributes: dict[str, Any] = {}
        if db.dbc and db.dbc.attributes:
            for k, attr in db.dbc.attributes.items():
                db_attributes[k] = str(attr.value)

        messages_out: list[dict[str, Any]] = []
        for msg in db.messages:
            pgn = j1939.extract_pgn_from_dbc_frame_id(msg.frame_id) if (msg.is_extended_frame or msg.protocol == "j1939") else None
            msg_attrs = {
                k: str(v.value) for k, v in (msg.dbc.attributes.items() if (msg.dbc and msg.dbc.attributes) else [])
            }
            signals_out: list[dict[str, Any]] = []
            for sig in msg.signals:
                val_type = "float" if sig.is_float else ("signed" if sig.is_signed else "unsigned")
                choices_dict = (
                    {int(k): str(v) for k, v in sig.choices.items()}
                    if sig.choices
                    else None
                )
                if choices_dict:
                    value_tables.append(
                        {
                            "name": f"{msg.name}.{sig.name}",
                            "choices": choices_dict,
                        }
                    )
                signals_out.append(
                    {
                        "name": sig.name,
                        "start_bit": sig.start,
                        "length": sig.length,
                        "byte_order": sig.byte_order,
                        "value_type": val_type,
                        "scale": float(sig.scale),
                        "offset": float(sig.offset),
                        "minimum": float(sig.minimum) if sig.minimum is not None else None,
                        "maximum": float(sig.maximum) if sig.maximum is not None else None,
                        "unit": sig.unit or "",
                        "receivers": list(sig.receivers),
                        "is_multiplexer": bool(sig.is_multiplexer),
                        "multiplexer_ids": list(sig.multiplexer_ids) if sig.multiplexer_ids else None,
                        "multiplexer_signal": sig.multiplexer_signal,
                        "spn": self._extract_signal_spn(sig),
                        "choices": choices_dict,
                        "comment": sig.comment or "",
                    }
                )

            messages_out.append(
                {
                    "frame_id": msg.frame_id,
                    "id_hex": f"0x{msg.frame_id:08X}" if msg.is_extended_frame else f"0x{msg.frame_id:03X}",
                    "name": msg.name,
                    "dlc": msg.length,
                    "is_extended": bool(msg.is_extended_frame),
                    "is_fd": bool(msg.is_fd),
                    "protocol": msg.protocol or ("j1939" if pgn is not None else "can"),
                    "pgn": pgn,
                    "pgn_hex": f"0x{pgn:05X}" if pgn is not None else None,
                    "senders": list(msg.senders),
                    "cycle_time": msg.cycle_time,
                    "comment": msg.comment or "",
                    "attributes": msg_attrs,
                    "signals": signals_out,
                    "bit_matrix": build_bit_matrix(msg),
                }
            )

        return {
            "dbc_id": loaded.dbc_id,
            "filename": loaded.filename,
            "version": db.version or "",
            "comment": getattr(db, "comment", None) or "",
            "attributes": db_attributes,
            "nodes": nodes,
            "value_tables": value_tables,
            "messages": messages_out,
        }

    def upsert_signal(
        self,
        dbc_id: str,
        frame_id: int,
        existing_signal_name: str | None,
        payload: SignalUpdatePayload,
    ) -> dict[str, Any]:
        """Update an existing signal or insert a new signal in a DBC message, validating bit bounds & overlaps."""
        loaded = self._databases.get(dbc_id)
        if loaded is None:
            raise KeyError(f"Unknown DBC ID: {dbc_id}")
        msg = loaded.frame_index.get(frame_id)
        if msg is None:
            raise KeyError(f"Message 0x{frame_id:X} not found in {loaded.filename}")

        new_bits = set(
            compute_signal_bits(
                start_bit=payload.start_bit,
                length=payload.length,
                byte_order=payload.byte_order,
                max_bytes=max(8, msg.length),
            )
        )

        # Check bit collisions against sibling signals (allowing distinct multiplex branches)
        new_mux_ids = set(payload.multiplexer_ids or [])
        for other in msg.signals:
            if existing_signal_name and other.name == existing_signal_name:
                continue
            if existing_signal_name is None and other.name == payload.name:
                raise ValueError(f"Signal '{payload.name}' already exists in message {msg.name}")

            other_mux_ids = set(other.multiplexer_ids or [])
            # Distinct non-empty mux branches sharing the same multiplexer can share bits
            if (
                not payload.is_multiplexer
                and not other.is_multiplexer
                and new_mux_ids
                and other_mux_ids
                and new_mux_ids.isdisjoint(other_mux_ids)
            ):
                continue

            other_bits = set(
                compute_signal_bits(
                    start_bit=other.start,
                    length=other.length,
                    byte_order=other.byte_order,
                    max_bytes=max(8, msg.length),
                )
            )
            overlap = sorted(new_bits & other_bits)
            if overlap:
                raise ValueError(
                    f"Bit overlap with signal '{other.name}' at bit(s) {overlap}"
                )

        choices_od: OrderedDict[int, str] | None = None
        if payload.choices:
            choices_od = OrderedDict(sorted((int(k), str(v)) for k, v in payload.choices.items()))

        conversion = BaseConversion.factory(
            scale=payload.scale,
            offset=payload.offset,
            choices=choices_od,
            is_float=(payload.value_type == "float"),
        )

        existing_sig = next((s for s in msg.signals if s.name == existing_signal_name), None)
        receivers = list(existing_sig.receivers) if existing_sig else []
        dbc_spec = existing_sig.dbc if existing_sig else None

        updated_sig = Signal(
            name=payload.name,
            start=payload.start_bit,
            length=payload.length,
            byte_order=payload.byte_order,
            is_signed=(payload.value_type in ("signed", "float")),
            conversion=conversion,
            minimum=payload.minimum,
            maximum=payload.maximum,
            unit=payload.unit or None,
            dbc_specifics=dbc_spec,
            comment=payload.comment,
            receivers=receivers,
            is_multiplexer=payload.is_multiplexer,
            multiplexer_ids=payload.multiplexer_ids,
            multiplexer_signal=payload.multiplexer_signal,
            spn=payload.spn,
        )

        if existing_sig is not None:
            idx = msg.signals.index(existing_sig)
            msg.signals[idx] = updated_sig
        else:
            msg.signals.append(updated_sig)

        msg.refresh(strict=False)
        loaded.db.refresh()
        loaded.rebuild_indices()
        return self.serialize_database_detail(dbc_id)

    def export_dbc_string(self, dbc_id: str) -> str:
        loaded = self._databases.get(dbc_id)
        if loaded is None:
            raise KeyError(f"Unknown DBC ID: {dbc_id}")
        return loaded.db.as_dbc_string()
