"""Read-only DBC signal discovery from observed receive (RX) CAN frames.

Analyzes a bounded sample of observed RX frames matching a selected channel,
exact arbitration ID, frame format (standard/extended, classic/FD), and message
length. Identifies contiguous changing bit ranges that are not covered by any
existing DBC signal (including Intel, Motorola, multiplexer, and multiplexed
branch signals) without mutating the database or claiming semantics, units,
scaling, signedness, or endianness from bit changes alone.
"""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any

from cantools.database.can import Message

from ..models import CanFrameRecord
from .engine import compute_signal_bits

DEFAULT_DISCOVERY_MAX_SAMPLES = 256
MAX_DISCOVERY_SAMPLES = 1000
MIN_DISCOVERY_SAMPLES = 2
MAX_SIGNAL_BITS = 64


def _parse_payload_bytes(data_hex: str) -> bytes | None:
    cleaned = data_hex.replace(" ", "").strip()
    if len(cleaned) % 2 != 0:
        return None
    if not cleaned:
        return b""
    try:
        return bytes.fromhex(cleaned)
    except ValueError:
        return None


def _is_synthetic_or_invalid_frame(frame: CanFrameRecord) -> bool:
    if frame.is_error or frame.is_remote:
        return True
    if frame.frame_type in ("ERR", "RTR"):
        return True
    if frame.j1939 is not None and frame.j1939.is_tp_reassembled:
        return True
    return False


def _collect_covered_bits(message: Message) -> tuple[set[int], bool, list[str]]:
    """Return all bit positions occupied by any signal in ``message``."""
    total_bits = max(0, int(message.length)) * 8
    covered: set[int] = set()
    warnings: list[str] = []
    is_multiplexed = bool(message.is_multiplexed())

    for sig in message.signals:
        if sig.is_multiplexer or sig.multiplexer_ids:
            is_multiplexed = True
        try:
            bits = compute_signal_bits(
                start_bit=sig.start,
                length=sig.length,
                byte_order=sig.byte_order,
                max_bytes=max(8, int(message.length)),
            )
        except ValueError:
            warnings.append(
                f"Existing signal '{sig.name}' has out-of-bounds bit layout and could not be fully mapped."
            )
            continue
        for bit_idx in bits:
            if 0 <= bit_idx < total_bits:
                covered.add(bit_idx)

    return covered, is_multiplexed, warnings


def _extract_raw_le(payload: bytes, start_bit: int, length: int) -> int:
    value = 0
    for offset in range(length):
        bit_idx = start_bit + offset
        if (payload[bit_idx // 8] >> (bit_idx % 8)) & 1:
            value |= 1 << offset
    return value


def _unique_candidate_name(base: str, existing_names: set[str]) -> str:
    if base not in existing_names:
        return base
    suffix = 2
    while f"{base}_{suffix}" in existing_names:
        suffix += 1
    return f"{base}_{suffix}"


def _group_contiguous_runs(bit_indices: list[int]) -> list[tuple[int, int]]:
    """Group sorted bit indices into contiguous (start_bit, length) runs <= 64 bits."""
    if not bit_indices:
        return []
    runs: list[tuple[int, int]] = []
    run_start = bit_indices[0]
    run_len = 1
    for bit_idx in bit_indices[1:]:
        if bit_idx == run_start + run_len and run_len < MAX_SIGNAL_BITS:
            run_len += 1
        else:
            runs.append((run_start, run_len))
            run_start = bit_idx
            run_len = 1
    runs.append((run_start, run_len))
    return runs


def discover_message_signals(
    dbc_id: str,
    message: Message,
    channel: str,
    frames: Sequence[CanFrameRecord],
    *,
    max_samples: int = DEFAULT_DISCOVERY_MAX_SAMPLES,
) -> dict[str, Any]:
    """Discover changing unassigned bit ranges for ``message`` on ``channel``.

    Read-only: never modifies ``message`` or its parent DBC database.
    """
    bounded_max = min(max(int(max_samples), MIN_DISCOVERY_SAMPLES), MAX_DISCOVERY_SAMPLES)
    expected_dlc = max(0, int(message.length))
    expected_ext = bool(message.is_extended_frame)
    expected_fd = bool(getattr(message, "is_fd", False))
    total_bits = expected_dlc * 8

    excluded_tx = 0
    excluded_wrong_format = 0
    excluded_synthetic_or_invalid = 0
    excluded_mismatched_length = 0
    valid_payloads: list[bytes] = []

    for frame in frames:
        if frame.channel != channel or frame.arbitration_id != message.frame_id:
            continue
        if bool(frame.is_extended) != expected_ext or bool(frame.is_fd) != expected_fd:
            excluded_wrong_format += 1
            continue
        if frame.direction != "Rx":
            excluded_tx += 1
            continue
        if _is_synthetic_or_invalid_frame(frame):
            excluded_synthetic_or_invalid += 1
            continue
        payload = _parse_payload_bytes(frame.data_hex)
        if payload is None:
            excluded_synthetic_or_invalid += 1
            continue
        if len(payload) != expected_dlc or frame.dlc != expected_dlc:
            excluded_mismatched_length += 1
            continue
        valid_payloads.append(payload)

    matched_rx_total = len(valid_payloads)
    used_payloads = valid_payloads[-bounded_max:]
    sample_count = len(used_payloads)

    covered_bits, is_multiplexed, layout_warnings = _collect_covered_bits(message)
    unassigned_bits = [b for b in range(total_bits) if b not in covered_bits]

    warnings: list[str] = [
        "Observed bit changes identify active unassigned bit ranges only; semantics, units, scaling, signedness, and endianness are not inferred."
    ]
    if is_multiplexed:
        warnings.append(
            "Message uses multiplexing; all multiplexer and multiplexed branch bits are treated as occupied to avoid unsafe overlaps."
        )
    warnings.extend(layout_warnings)

    excluded_counts = {
        "tx": excluded_tx,
        "wrong_format": excluded_wrong_format,
        "synthetic_or_invalid": excluded_synthetic_or_invalid,
        "mismatched_length": excluded_mismatched_length,
    }

    base_result: dict[str, Any] = {
        "dbc_id": dbc_id,
        "frame_id": int(message.frame_id),
        "id_hex": f"0x{message.frame_id:08X}" if expected_ext else f"0x{message.frame_id:03X}",
        "message_name": message.name,
        "channel": channel,
        "is_extended": expected_ext,
        "is_fd": expected_fd,
        "expected_dlc": expected_dlc,
        "max_samples": bounded_max,
        "min_samples": MIN_DISCOVERY_SAMPLES,
        "matched_rx_total": matched_rx_total,
        "sample_count": sample_count,
        "excluded_counts": excluded_counts,
        "total_bits": total_bits,
        "covered_bit_count": len(covered_bits),
        "unassigned_bit_count": len(unassigned_bits),
        "changing_unassigned_bit_count": 0,
        "is_multiplexed": is_multiplexed,
        "warnings": warnings,
        "candidates": [],
    }

    if expected_dlc == 0:
        return {
            **base_result,
            "status": "no_changes",
            "message": f"Message {message.name} has DLC 0; there are no payload bits to inspect.",
        }

    if len(unassigned_bits) == 0:
        return {
            **base_result,
            "status": "fully_covered",
            "message": (
                f"All {total_bits} payload bits in {message.name} are already covered by existing DBC signals."
            ),
        }

    if sample_count < MIN_DISCOVERY_SAMPLES:
        skipped_total = sum(excluded_counts.values())
        skip_note = (
            f" ({skipped_total} non-matching or excluded frame(s) ignored)" if skipped_total else ""
        )
        return {
            **base_result,
            "status": "insufficient_data",
            "message": (
                f"Observed {sample_count} valid matching RX frame(s) on {channel} for "
                f"{base_result['id_hex']} ({expected_dlc}B); at least {MIN_DISCOVERY_SAMPLES} "
                f"valid RX frames are required to detect bit changes{skip_note}."
            ),
        }

    changing_unassigned: list[int] = []
    for bit_idx in unassigned_bits:
        byte_idx = bit_idx // 8
        mask = 1 << (bit_idx % 8)
        first_val = 1 if (used_payloads[0][byte_idx] & mask) else 0
        for payload in used_payloads[1:]:
            cur_val = 1 if (payload[byte_idx] & mask) else 0
            if cur_val != first_val:
                changing_unassigned.append(bit_idx)
                break

    if not changing_unassigned:
        return {
            **base_result,
            "status": "no_changes",
            "message": (
                f"Analyzed {sample_count} valid RX frames on {channel}; none of the "
                f"{len(unassigned_bits)} unassigned bit(s) changed across the sample."
            ),
        }

    runs = _group_contiguous_runs(changing_unassigned)
    used_names = {sig.name for sig in message.signals}
    candidates: list[dict[str, Any]] = []

    for start_bit, length in runs:
        end_bit = start_bit + length - 1
        byte_span = sorted({b // 8 for b in range(start_bit, end_bit + 1)})
        spans_multiple_bytes = len(byte_span) > 1

        raw_values = [_extract_raw_le(p, start_bit, length) for p in used_payloads]
        transition_count = sum(
            1 for idx in range(1, len(raw_values)) if raw_values[idx] != raw_values[idx - 1]
        )
        unique_value_count = len(set(raw_values))
        min_raw_le = min(raw_values)
        max_raw_le = max(raw_values)

        suggested_name = _unique_candidate_name(f"Discovered_B{start_bit}_L{length}", used_names)
        used_names.add(suggested_name)

        bit_label = f"Bit {start_bit}" if length == 1 else f"Bits {start_bit}..{end_bit}"
        byte_label = (
            f"Byte {byte_span[0]}"
            if len(byte_span) == 1
            else f"Bytes {byte_span[0]}..{byte_span[-1]}"
        )
        range_label = (
            f"raw unsigned LE {min_raw_le}..{max_raw_le}"
            if spans_multiple_bytes
            else f"raw unsigned {min_raw_le}..{max_raw_le}"
        )
        caveat = (
            "Endianness (Intel/Motorola), signedness, scaling, and units are not inferred."
            if spans_multiple_bytes
            else "Semantics, signedness, scaling, and units are not inferred."
        )
        evidence_summary = (
            f"{bit_label} ({byte_label}) changed {transition_count} time(s) across "
            f"{sample_count} RX frames ({unique_value_count} distinct pattern(s); {range_label}). "
            f"{caveat}"
        )

        candidates.append(
            {
                "id": f"cand_b{start_bit}_l{length}",
                "suggested_name": suggested_name,
                "start_bit": start_bit,
                "length": length,
                "end_bit": end_bit,
                "byte_span": byte_span,
                "spans_multiple_bytes": spans_multiple_bytes,
                "sample_count": sample_count,
                "transition_count": transition_count,
                "unique_value_count": unique_value_count,
                "min_raw_le": min_raw_le,
                "max_raw_le": max_raw_le,
                "changing_bit_indices": list(range(start_bit, end_bit + 1)),
                "evidence_summary": evidence_summary,
                "default_draft": {
                    "name": suggested_name,
                    "start_bit": start_bit,
                    "length": length,
                    "byte_order": "little_endian",
                    "value_type": "unsigned",
                    "scale": 1.0,
                    "offset": 0.0,
                    "minimum": None,
                    "maximum": None,
                    "unit": "",
                    "receivers": [],
                    "is_multiplexer": False,
                    "multiplexer_ids": None,
                    "multiplexer_signal": None,
                    "spn": None,
                    "choices": None,
                    "comment": "",
                },
            }
        )

    return {
        **base_result,
        "status": "ok",
        "changing_unassigned_bit_count": len(changing_unassigned),
        "message": (
            f"Found {len(candidates)} changing unassigned bit range(s) across "
            f"{sample_count} valid RX frames on {channel}."
        ),
        "candidates": candidates,
    }
