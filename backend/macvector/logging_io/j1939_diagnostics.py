"""Strictly passive, bounded offline SAE J1939 fault and network analyzer.

Reads previously recorded local .asc/.blf/.csv logs via recording_reader.iter_recording.
Decodes Address Claimed (PGN 60928), DM1 (PGN 65226), and DM2 (PGN 65227) from 29-bit
frames and completed multi-packet (BAM / RTS-CTS) messages without transmitting on any bus.
"""

from __future__ import annotations

from dataclasses import dataclass, field
import math
from pathlib import Path
from typing import Any

from ..dbc.engine import DbcEngine
from ..j1939 import decoder as j1939
from .recorder import is_unidentified_error
from .recording_reader import ReadReport, iter_recording

MAX_J1939_LOG_FILE_BYTES = 512 * 1024 * 1024  # 512 MiB
DEFAULT_MAX_FRAMES = 500_000
HARD_MAX_FRAMES = 2_000_000
DEFAULT_MAX_TIMELINE_EVENTS = 1_000
HARD_MAX_TIMELINE_EVENTS = 5_000
DEFAULT_MAX_FAULTS = 2_000
HARD_MAX_FAULTS = 10_000
MAX_MALFORMED_MESSAGES = 500
MAX_OCCURRENCE_CHANGES_PER_FAULT = 128
MAX_NAME_HISTORY_PER_UNIT = 64

PGN_ACL = 60928  # 0x0EE00 Address Claimed
PGN_DM1 = 65226  # 0x0FECA Active Diagnostic Trouble Codes
PGN_DM2 = 65227  # 0x0FECB Previously Active Diagnostic Trouble Codes
SA_CANNOT_CLAIM = 254  # 0xFE

_LAMP_STATUS_MAP: dict[int, str] = {
    0: "off",
    1: "on",
    2: "reserved",
    3: "not_available",
}

_LAMP_FLASH_MAP: dict[int, str] = {
    0: "slow",
    1: "fast",
    2: "reserved",
    3: "not_available",
}


def decode_j1939_lamps(byte0: int, byte1: int) -> dict[str, str]:
    """Decode DM1/DM2 lamp status (byte 1) and flash status (byte 2)."""
    return {
        "protect": _LAMP_STATUS_MAP[(byte0 >> 0) & 0x03],
        "amber_warning": _LAMP_STATUS_MAP[(byte0 >> 2) & 0x03],
        "red_stop": _LAMP_STATUS_MAP[(byte0 >> 4) & 0x03],
        "malfunction_indicator": _LAMP_STATUS_MAP[(byte0 >> 6) & 0x03],
        "protect_flash": _LAMP_FLASH_MAP[(byte1 >> 0) & 0x03],
        "amber_warning_flash": _LAMP_FLASH_MAP[(byte1 >> 2) & 0x03],
        "red_stop_flash": _LAMP_FLASH_MAP[(byte1 >> 4) & 0x03],
        "malfunction_indicator_flash": _LAMP_FLASH_MAP[(byte1 >> 6) & 0x03],
    }


def decode_j1939_name(payload: bytes) -> dict[str, Any] | None:
    """Decode an 8-byte little-endian SAE J1939 NAME from PGN 60928."""
    if len(payload) < 8:
        return None
    raw = payload[:8]
    val = int.from_bytes(raw, "little")
    return {
        "name_hex": f"0x{val:016X}",
        "raw_hex": raw.hex().upper(),
        "identity_number": val & 0x1FFFFF,
        "manufacturer_code": (val >> 21) & 0x7FF,
        "ecu_instance": (val >> 32) & 0x07,
        "function_instance": (val >> 35) & 0x1F,
        "function": (val >> 40) & 0xFF,
        "reserved": (val >> 48) & 0x01,
        "vehicle_system": (val >> 49) & 0x7F,
        "vehicle_system_instance": (val >> 56) & 0x0F,
        "industry_group": (val >> 60) & 0x07,
        "arbitrary_address_capable": bool((val >> 63) & 0x01),
    }


@dataclass(frozen=True)
class DecodedDtc:
    spn: int | None
    spn_ambiguous: bool
    conversion_method: int
    fmi: int
    occurrence_count: int | None
    raw_dtc_hex: str
    fault_key: tuple[Any, ...]


def decode_dm_payload(payload: bytes) -> tuple[dict[str, str] | None, list[DecodedDtc], str | None]:
    """Decode DM1 or DM2 payload into (lamps, dtcs, malformed_reason).

    - Bytes 0..1 are lamp status and lamp flash.
    - At least one complete fault entry is required (6 bytes). A shorter payload proves
      nothing about the faults, even when it is padded with 0xFF.
    - Remaining bytes are 4-byte fault entries.
    - All-zero 4-byte entries mean "no fault".
    - Trailing 0xFF bytes are ignored only when all remaining bytes are 0xFF.
    - Incomplete non-0xFF trailing bytes are reported as malformed without guessing,
      while complete preceding 4-byte fault entries are preserved.
    """
    if len(payload) < 6:
        return None, [], (
            f"Payload too short ({len(payload)} bytes; "
            "expected at least 6 for lamps and one fault entry)."
        )

    lamps = decode_j1939_lamps(payload[0], payload[1])
    rem = payload[2:]
    dtcs: list[DecodedDtc] = []
    malformed_reason: str | None = None

    offset = 0
    rem_len = len(rem)
    while offset < rem_len:
        if all(b == 0xFF for b in rem[offset:]):
            break
        remaining = rem_len - offset
        if remaining < 4:
            malformed_reason = (
                f"Incomplete 4-byte fault entry ({remaining} trailing non-0xFF byte(s))."
            )
            break

        entry = rem[offset : offset + 4]
        offset += 4

        if entry == b"\x00\x00\x00\x00":
            continue

        b0, b1, b2, b3 = entry[0], entry[1], entry[2], entry[3]
        cm = (b3 >> 7) & 0x01
        oc_raw = b3 & 0x7F
        occurrence_count = None if oc_raw == 127 else oc_raw
        fmi = b2 & 0x1F
        raw_dtc_hex = entry.hex().upper()

        if cm == 1:
            spn = None
            spn_ambiguous = True
            # Mask off occurrence count bits when correlating ambiguous CM=1 entries across frames.
            fault_key: tuple[Any, ...] = ("raw", entry[:3].hex().upper(), cm)
        else:
            spn = b0 | (b1 << 8) | ((b2 >> 5) << 16)
            spn_ambiguous = False
            fault_key = ("spn", spn, fmi)

        dtcs.append(
            DecodedDtc(
                spn=spn,
                spn_ambiguous=spn_ambiguous,
                conversion_method=cm,
                fmi=fmi,
                occurrence_count=occurrence_count,
                raw_dtc_hex=raw_dtc_hex,
                fault_key=fault_key,
            )
        )

    return lamps, dtcs, malformed_reason


def _build_dbc_spn_name_map(
    dbc_engine: DbcEngine | None,
    channel_dbc_ids: dict[str, list[str]] | None,
) -> dict[str, dict[int, str]]:
    """Collect SPN -> signal name mappings from loaded DBCs per channel (no SAE tables)."""
    if dbc_engine is None or not channel_dbc_ids:
        return {}
    by_channel: dict[str, dict[int, str]] = {}
    for ch, dbc_ids in channel_dbc_ids.items():
        if not dbc_ids:
            continue
        spn_map: dict[int, str] = {}
        for dbc_id in dbc_ids:
            loaded = dbc_engine.get_loaded(dbc_id)
            if loaded is None:
                continue
            for msg in loaded.db.messages:
                for sig in msg.signals:
                    spn = DbcEngine._extract_signal_spn(sig)
                    if spn is not None and spn not in spn_map:
                        spn_map[spn] = sig.name
        if spn_map:
            by_channel[ch] = spn_map
    return by_channel


@dataclass
class _NameClaimEntry:
    name_info: dict[str, Any]
    first_seen: float
    last_seen: float
    claim_count: int
    cannot_claim: bool


@dataclass
class _UnitState:
    channel: str
    sa: int
    first_seen: float
    last_seen: float
    frame_count: int = 0
    dm1_count: int = 0
    valid_dm1_count: int = 0
    dm2_count: int = 0
    valid_dm2_count: int = 0
    incomplete_transfers: int = 0
    transfers_open_at_frame_limit: int = 0
    data_packets_without_transfer: int = 0
    malformed_messages: int = 0
    unreadable_address_claims: int = 0
    dm1_faults_left_out: bool = False
    dm2_faults_left_out: bool = False
    cannot_claim: bool = False
    has_address_conflict: bool = False
    current_name: dict[str, Any] | None = None
    active_holder_name_hex: str | None = None
    # Separates periods without a known holder, so unknown senders are never mixed.
    unknown_period: int = 0
    name_history: list[_NameClaimEntry] = field(default_factory=list)

    @property
    def device_key(self) -> str:
        """Identity used to keep faults per device: the holder's NAME or the unknown period."""
        return self.active_holder_name_hex or f"unknown#{self.unknown_period}"

    def record_frame(self, ts: float) -> None:
        self.frame_count += 1
        if ts < self.first_seen:
            self.first_seen = ts
        if ts > self.last_seen:
            self.last_seen = ts


@dataclass
class _OpenTransfer:
    """Mirror of one transport session of the reassembler."""

    last_activity_at: float
    announcement: bytes
    total_bytes: int
    total_packets: int  # 0 for a rejected announcement, which never completes
    # A data packet or the receiver's end-of-message acknowledgement was seen.
    data_sent: bool = False


@dataclass
class _FaultAggregate:
    channel: str
    sa: int
    device_name_hex: str | None
    dm_type: str  # "DM1" | "DM2"
    spn: int | None
    spn_name: str | None
    spn_ambiguous: bool
    conversion_method: int
    fmi: int
    raw_dtc_hex: str
    first_seen: float
    last_seen: float
    message_count: int
    occurrence_count: int | None
    occurrence_changes: list[dict[str, Any]]
    lamps: dict[str, str]
    first_seen_name: dict[str, Any] | None
    state: str  # "last_seen" | "cleared" | "snapshot"
    cleared_at: float | None = None


@dataclass
class _OpenDm1Interval:
    channel: str
    sa: int
    spn: int | None
    spn_name: str | None
    spn_ambiguous: bool
    fmi: int
    raw_dtc_hex: str
    start_time: float
    last_seen: float
    message_count: int
    occurrence_count: int | None
    first_seen_name_hex: str | None


def analyze_j1939_log(
    path: Path,
    *,
    filename: str,
    channel: str | None = None,
    max_frames: int = DEFAULT_MAX_FRAMES,
    max_timeline_events: int = DEFAULT_MAX_TIMELINE_EVENTS,
    max_faults: int = DEFAULT_MAX_FAULTS,
    channel_dbc_ids: dict[str, list[str]] | None = None,
    dbc_engine: DbcEngine | None = None,
) -> dict[str, Any]:
    """Passively analyze SAE J1939 control units, Address Claimed, DM1/DM2 faults, and timeline."""
    channel_filter = channel.strip() if isinstance(channel, str) and channel.strip() else None
    bounded_frames = max(1, min(int(max_frames), HARD_MAX_FRAMES))
    bounded_timeline = max(1, min(int(max_timeline_events), HARD_MAX_TIMELINE_EVENTS))
    bounded_faults = max(1, min(int(max_faults), HARD_MAX_FAULTS))

    if path.stat().st_size > MAX_J1939_LOG_FILE_BYTES:
        raise ValueError(
            f"Recording '{filename}' exceeds the 512 MiB J1939 analysis limit."
        )

    spn_names_by_channel = _build_dbc_spn_name_map(dbc_engine, channel_dbc_ids)
    tp_timeout_s = 5.0
    reassembler = j1939.J1939TransportReassembler(session_timeout_s=tp_timeout_s)
    # Shadow map mirroring active TP sessions, keyed by (channel, sa, da).
    active_tp: dict[tuple[str, int, int], _OpenTransfer] = {}

    units: dict[tuple[str, int], _UnitState] = {}
    # Each NAME's latest claimed SA per channel (None after cannot-claim).
    name_current_sa: dict[tuple[str, str], int | None] = {}
    # NAMEs whose latest claim is this (channel, SA).
    claimants: dict[tuple[str, int], dict[str, dict[str, Any]]] = {}
    # Faults keyed by (channel, sa, device_key, dm_type, fault_key) so they stay per device.
    faults: dict[tuple[str, int, str, str, tuple[Any, ...]], _FaultAggregate] = {}
    # Per (channel, sa, device_key): open DM1 intervals, and DM1 faults not yet cleared.
    # A closed interval can belong to an uncleared fault (the device lost and regained its SA).
    open_dm1: dict[tuple[str, int, str], dict[tuple[Any, ...], _OpenDm1Interval]] = {}
    uncleared_dm1: dict[tuple[str, int, str], dict[tuple[Any, ...], _FaultAggregate]] = {}
    raw_timeline: list[dict[str, Any]] = []
    malformed_messages: list[dict[str, Any]] = []

    timeline_cap_hit = False
    malformed_cap_hit = False
    fault_cap_hit = False
    name_history_cap_hit = False
    occurrence_changes_cap_hit = False

    scanned_frames = 0
    total_frames = 0
    j1939_frames = 0
    ignored_standard_frames = 0
    error_frames = 0
    remote_frames = 0
    dm1_message_count = 0
    valid_dm1_message_count = 0
    dm2_message_count = 0
    valid_dm2_message_count = 0
    acl_message_count = 0
    min_ts: float | None = None
    max_ts: float | None = None
    channels_seen_set: set[str] = set()
    truncated = False
    frame_limit_hit = False
    truncation_reasons: list[str] = []

    def get_unit(ch: str, sa: int, ts: float) -> _UnitState:
        key = (ch, sa)
        u = units.get(key)
        if u is None:
            u = _UnitState(channel=ch, sa=sa, first_seen=ts, last_seen=ts)
            units[key] = u
        return u

    def add_timeline_event(event: dict[str, Any]) -> None:
        nonlocal timeline_cap_hit
        if len(raw_timeline) >= HARD_MAX_TIMELINE_EVENTS * 2:
            timeline_cap_hit = True
            return
        raw_timeline.append(event)

    def add_malformed(
        ch: str,
        sa: int,
        ts: float,
        pgn: int,
        message_type: str,
        payload: bytes,
        reason: str,
    ) -> None:
        nonlocal malformed_cap_hit
        unit = get_unit(ch, sa, ts)
        unit.malformed_messages += 1
        if len(malformed_messages) >= MAX_MALFORMED_MESSAGES:
            malformed_cap_hit = True
            return
        malformed_messages.append({
            "channel": ch,
            "source_address": sa,
            "sa_hex": f"0x{sa:02X}",
            "timestamp": ts,
            "pgn": pgn,
            "message_type": message_type,
            "length": len(payload),
            "raw_hex": payload[:64].hex().upper(),
            "reason": reason,
        })

    def add_fault_interval(interval: _OpenDm1Interval, cleared_at: float | None) -> None:
        add_timeline_event({
            "kind": "fault_interval",
            "channel": interval.channel,
            "source_address": interval.sa,
            "sa_hex": f"0x{interval.sa:02X}",
            "dm_type": "DM1",
            "spn": interval.spn,
            "spn_name": interval.spn_name,
            "spn_ambiguous": interval.spn_ambiguous,
            "fmi": interval.fmi,
            "raw_dtc_hex": interval.raw_dtc_hex,
            "start_time": interval.start_time,
            "end_time": cleared_at,
            "last_seen": interval.last_seen,
            "state": "last_seen" if cleared_at is None else "cleared",
            "message_count": interval.message_count,
            "occurrence_count": interval.occurrence_count,
            "first_seen_name_hex": interval.first_seen_name_hex,
        })

    def close_open_dm1(ch: str, unit: _UnitState) -> None:
        """End the current device's DM1 intervals as last_seen (not cleared)."""
        for interval in open_dm1.pop((ch, unit.sa, unit.device_key), {}).values():
            add_fault_interval(interval, None)

    def add_occurrence_change(agg: _FaultAggregate, change: dict[str, Any]) -> None:
        nonlocal occurrence_changes_cap_hit
        if len(agg.occurrence_changes) < MAX_OCCURRENCE_CHANGES_PER_FAULT:
            agg.occurrence_changes.append(change)
        else:
            occurrence_changes_cap_hit = True

    def bind_unknown_device(ch: str, unit: _UnitState, name_hex: str) -> None:
        """Give faults of the current unknown sender to the NAME that now claims the SA.

        first_seen_name stays None for faults first seen before the claim.
        """
        old_dev = (ch, unit.sa, unit.device_key)
        new_dev = (ch, unit.sa, name_hex)
        for old_key in [k for k in faults if k[:3] == old_dev]:
            agg = faults.pop(old_key)
            agg.device_name_hex = name_hex
            new_key = (*new_dev, old_key[3], old_key[4])
            known = faults.get(new_key)
            if known is None:
                faults[new_key] = agg
            else:
                # The NAME held this SA before: continue its earlier fault record.
                known.last_seen = agg.last_seen
                known.message_count += agg.message_count
                known.lamps = agg.lamps
                known.raw_dtc_hex = agg.raw_dtc_hex
                known.state = agg.state
                known.cleared_at = agg.cleared_at
                for change in agg.occurrence_changes:
                    previous = known.occurrence_changes[-1:]
                    if (
                        not previous
                        or previous[0]["occurrence_count"] != change["occurrence_count"]
                    ):
                        add_occurrence_change(known, change)
                known.occurrence_count = agg.occurrence_count
                agg = known
            if agg.dm_type == "DM1":
                uncleared_dm1.get(old_dev, {}).pop(old_key[4], None)
                uncleared = uncleared_dm1.setdefault(new_dev, {})
                if agg.state == "cleared":
                    uncleared.pop(old_key[4], None)
                else:
                    uncleared[old_key[4]] = agg
        intervals = open_dm1.pop(old_dev, None)
        if intervals:
            open_dm1.setdefault(new_dev, {}).update(intervals)

    def release_address(ch: str, name_hex: str) -> None:
        """Release the SA a NAME claimed before it moved or sent cannot-claim."""
        prev_sa = name_current_sa.get((ch, name_hex))
        if prev_sa is None:
            return
        remaining = claimants.get((ch, prev_sa), {})
        remaining.pop(name_hex, None)
        prev_unit = units.get((ch, prev_sa))
        if prev_unit is None or prev_unit.active_holder_name_hex != name_hex:
            return
        close_open_dm1(ch, prev_unit)
        if len(remaining) == 1:
            # The other party of a conflict still claims this SA, so it holds it again.
            prev_unit.active_holder_name_hex, prev_unit.current_name = next(
                iter(remaining.items())
            )
        else:
            prev_unit.active_holder_name_hex = None
            prev_unit.current_name = None
            prev_unit.unknown_period += 1

    def record_name(unit: _UnitState, decoded: dict[str, Any], ts: float) -> None:
        nonlocal name_history_cap_hit
        last = unit.name_history[-1] if unit.name_history else None
        if last is not None and last.name_info["name_hex"] == decoded["name_hex"]:
            last.last_seen = ts
            last.claim_count += 1
        elif len(unit.name_history) < MAX_NAME_HISTORY_PER_UNIT:
            unit.name_history.append(
                _NameClaimEntry(
                    name_info=decoded,
                    first_seen=ts,
                    last_seen=ts,
                    claim_count=1,
                    cannot_claim=unit.sa == SA_CANNOT_CLAIM,
                )
            )
        else:
            name_history_cap_hit = True

    def evict_shadow_tp(now: float) -> None:
        expired = [k for k, session in active_tp.items() if (now - session.last_activity_at) > tp_timeout_s]
        for k in expired:
            active_tp.pop(k, None)
            ch_e, sa_e, _da_e = k
            unit = units.get((ch_e, sa_e))
            if unit is not None:
                unit.incomplete_transfers += 1

    def handle_acl(ch: str, sa: int, ts: float, payload: bytes) -> None:
        nonlocal acl_message_count
        acl_message_count += 1
        unit = get_unit(ch, sa, ts)
        decoded = decode_j1939_name(payload)
        if decoded is None:
            unit.unreadable_address_claims += 1
            add_malformed(
                ch, sa, ts, PGN_ACL, "ACL", payload,
                f"Address Claimed payload too short ({len(payload)} bytes; expected 8).",
            )
            return

        name_hex = decoded["name_hex"]
        prev_sa = name_current_sa.get((ch, name_hex))

        if sa == SA_CANNOT_CLAIM:
            unit.cannot_claim = True
            release_address(ch, name_hex)
            name_current_sa[(ch, name_hex)] = None
            record_name(unit, decoded, ts)
            unit.current_name = decoded
            unit.active_holder_name_hex = name_hex
            add_timeline_event({
                "kind": "cannot_claim",
                "channel": ch,
                "source_address": sa,
                "sa_hex": f"0x{sa:02X}",
                "start_time": ts,
                "end_time": None,
                "last_seen": ts,
                "name_hex": name_hex,
                "previous_source_address": prev_sa,
                "state": "cannot_claim",
            })
            return

        record_name(unit, decoded, ts)
        # Re-affirming claim by the current holder of this SA.
        if unit.active_holder_name_hex == name_hex:
            return

        if unit.active_holder_name_hex is None:
            bind_unknown_device(ch, unit, name_hex)
        else:
            close_open_dm1(ch, unit)
        if prev_sa != sa:
            release_address(ch, name_hex)

        # Conflict only if another NAME's latest claim is still this SA.
        sa_claimants = claimants.setdefault((ch, sa), {})
        is_conflict = any(other != name_hex for other in sa_claimants)
        if is_conflict:
            unit.has_address_conflict = True
        sa_claimants[name_hex] = decoded
        name_current_sa[(ch, name_hex)] = sa
        unit.current_name = decoded
        unit.active_holder_name_hex = name_hex

        if is_conflict:
            add_timeline_event({
                "kind": "address_conflict",
                "channel": ch,
                "source_address": sa,
                "sa_hex": f"0x{sa:02X}",
                "start_time": ts,
                "end_time": None,
                "last_seen": ts,
                "name_hex": name_hex,
                "previous_source_address": prev_sa if prev_sa != sa else None,
                "state": "conflict",
            })
        elif prev_sa is not None and prev_sa != sa:
            add_timeline_event({
                "kind": "address_changed",
                "channel": ch,
                "source_address": sa,
                "sa_hex": f"0x{sa:02X}",
                "start_time": ts,
                "end_time": None,
                "last_seen": ts,
                "name_hex": name_hex,
                "previous_source_address": prev_sa,
                "state": "changed",
            })
        else:
            add_timeline_event({
                "kind": "address_claimed",
                "channel": ch,
                "source_address": sa,
                "sa_hex": f"0x{sa:02X}",
                "start_time": ts,
                "end_time": None,
                "last_seen": ts,
                "name_hex": name_hex,
                "previous_source_address": None,
                "state": "claimed",
            })

    def handle_dm(ch: str, sa: int, ts: float, pgn: int, payload: bytes) -> None:
        nonlocal dm1_message_count, valid_dm1_message_count
        nonlocal dm2_message_count, valid_dm2_message_count
        nonlocal fault_cap_hit

        dm_type = "DM1" if pgn == PGN_DM1 else "DM2"
        unit = get_unit(ch, sa, ts)
        if dm_type == "DM1":
            dm1_message_count += 1
            unit.dm1_count += 1
        else:
            dm2_message_count += 1
            unit.dm2_count += 1

        lamps, dtcs, malformed_reason = decode_dm_payload(payload)
        is_malformed = malformed_reason is not None or lamps is None
        if is_malformed:
            add_malformed(
                ch,
                sa,
                ts,
                pgn,
                dm_type,
                payload,
                malformed_reason or "Malformed DM payload.",
            )
            if lamps is None:
                return
        else:
            if dm_type == "DM1":
                valid_dm1_message_count += 1
                unit.valid_dm1_count += 1
            else:
                valid_dm2_message_count += 1
                unit.valid_dm2_count += 1

        spn_map = spn_names_by_channel.get(ch)
        device_name_hex = unit.active_holder_name_hex
        device = (ch, sa, unit.device_key)
        current_name_snapshot = (
            dict(unit.current_name)
            if (unit.current_name is not None and device_name_hex is not None)
            else None
        )

        seen_keys_in_msg: set[tuple[Any, ...]] = set()
        for dtc in dtcs:
            if dtc.fault_key in seen_keys_in_msg:
                continue
            seen_keys_in_msg.add(dtc.fault_key)
            spn_name = (
                spn_map.get(dtc.spn)
                if (spn_map is not None and dtc.spn is not None and not dtc.spn_ambiguous)
                else None
            )

            agg_key = (*device, dm_type, dtc.fault_key)
            agg = faults.get(agg_key)
            if agg is None:
                if len(faults) >= bounded_faults:
                    fault_cap_hit = True
                    if dm_type == "DM1":
                        unit.dm1_faults_left_out = True
                    else:
                        unit.dm2_faults_left_out = True
                    continue
                occ_changes = (
                    [{"timestamp": ts, "occurrence_count": dtc.occurrence_count}]
                    if dtc.occurrence_count is not None
                    else []
                )
                agg = _FaultAggregate(
                    channel=ch,
                    sa=sa,
                    device_name_hex=device_name_hex,
                    dm_type=dm_type,
                    spn=dtc.spn,
                    spn_name=spn_name,
                    spn_ambiguous=dtc.spn_ambiguous,
                    conversion_method=dtc.conversion_method,
                    fmi=dtc.fmi,
                    raw_dtc_hex=dtc.raw_dtc_hex,
                    first_seen=ts,
                    last_seen=ts,
                    message_count=1,
                    occurrence_count=dtc.occurrence_count,
                    occurrence_changes=occ_changes,
                    lamps=lamps,
                    first_seen_name=current_name_snapshot,
                    state="snapshot" if dm_type == "DM2" else "last_seen",
                    cleared_at=None,
                )
                faults[agg_key] = agg
            else:
                agg.last_seen = ts
                agg.message_count += 1
                agg.lamps = lamps
                agg.raw_dtc_hex = dtc.raw_dtc_hex
                if dm_type == "DM1":
                    agg.state = "last_seen"
                    agg.cleared_at = None
                if dtc.occurrence_count != agg.occurrence_count:
                    agg.occurrence_count = dtc.occurrence_count
                    if dtc.occurrence_count is not None:
                        add_occurrence_change(
                            agg, {"timestamp": ts, "occurrence_count": dtc.occurrence_count}
                        )

            if dm_type == "DM1":
                uncleared_dm1.setdefault(device, {})[dtc.fault_key] = agg
                intervals = open_dm1.setdefault(device, {})
                interval = intervals.get(dtc.fault_key)
                if interval is None:
                    intervals[dtc.fault_key] = _OpenDm1Interval(
                        channel=ch,
                        sa=sa,
                        spn=dtc.spn,
                        spn_name=spn_name,
                        spn_ambiguous=dtc.spn_ambiguous,
                        fmi=dtc.fmi,
                        raw_dtc_hex=dtc.raw_dtc_hex,
                        start_time=ts,
                        last_seen=ts,
                        message_count=1,
                        occurrence_count=dtc.occurrence_count,
                        first_seen_name_hex=device_name_hex,
                    )
                else:
                    interval.last_seen = ts
                    interval.message_count += 1
                    interval.occurrence_count = dtc.occurrence_count
                    interval.raw_dtc_hex = dtc.raw_dtc_hex
            else:
                # DM2 is a snapshot, not an interval.
                add_timeline_event({
                    "kind": "dm2_snapshot",
                    "channel": ch,
                    "source_address": sa,
                    "sa_hex": f"0x{sa:02X}",
                    "dm_type": "DM2",
                    "spn": dtc.spn,
                    "spn_name": spn_name,
                    "spn_ambiguous": dtc.spn_ambiguous,
                    "fmi": dtc.fmi,
                    "raw_dtc_hex": dtc.raw_dtc_hex,
                    "start_time": ts,
                    "end_time": None,
                    "last_seen": ts,
                    "state": "snapshot",
                    "message_count": 1,
                    "occurrence_count": dtc.occurrence_count,
                    "first_seen_name_hex": device_name_hex,
                })

        # Only a valid (non-malformed) DM1 from the SAME device may clear its open faults.
        if dm_type == "DM1" and not is_malformed:
            uncleared = uncleared_dm1.get(device, {})
            for fault_key in [k for k in uncleared if k not in seen_keys_in_msg]:
                agg = uncleared.pop(fault_key)
                agg.state = "cleared"
                agg.cleared_at = ts
                interval = open_dm1.get(device, {}).pop(fault_key, None)
                if interval is not None:
                    add_fault_interval(interval, ts)

    report = ReadReport()
    rows = iter_recording(path, report)
    try:
        for frame in rows:
            if scanned_frames >= bounded_frames:
                truncated = frame_limit_hit = True
                truncation_reasons.append(f"Scan limited to {bounded_frames} CAN frames.")
                break
            scanned_frames += 1

            ch = str(frame["channel"])
            channels_seen_set.add(ch)
            if channel_filter is not None and ch != channel_filter:
                continue

            ts = float(frame["timestamp"])
            if not math.isfinite(ts):
                continue

            if min_ts is None or ts < min_ts:
                min_ts = ts
            if max_ts is None or ts > max_ts:
                max_ts = ts

            total_frames += 1

            # Error frames are never messages and must never be decoded or disrupt TP sessions.
            if bool(frame["is_error"]) or is_unidentified_error(frame):
                error_frames += 1
                continue

            if bool(frame["is_remote"]):
                remote_frames += 1
                continue

            if not bool(frame["is_extended"]):
                ignored_standard_frames += 1
                continue

            j1939_frames += 1
            arb_id = int(frame["arbitration_id"])
            data: bytes = frame["data"]

            evict_shadow_tp(ts)
            info, reassembled = reassembler.feed(ch, ts, arb_id, data)
            unit = get_unit(ch, info.sa, ts)
            unit.record_frame(ts)

            # Mirror TP session lifecycle to count incomplete transfers per unit.
            if info.pgn == j1939.PGN_TP_CM and len(data) >= 8:
                ctrl = data[0]
                if ctrl in (j1939.TP_CTRL_BAM, j1939.TP_CTRL_RTS):
                    tp_key = (ch, info.sa, 0xFF if ctrl == j1939.TP_CTRL_BAM else info.da)
                    announcement = bytes(data[:8])
                    replaced = active_tp.get(tp_key)
                    # The same RTS again before any data is a retry of one message. After data
                    # it can be the next message, with the rest of the first one not logged.
                    is_retry = (
                        replaced is not None
                        and ctrl == j1939.TP_CTRL_RTS
                        and replaced.announcement == announcement
                        and not replaced.data_sent
                    )
                    if replaced is not None and not is_retry:
                        unit.incomplete_transfers += 1
                    # A rejected announcement never completes, so it ends as incomplete too.
                    active_tp[tp_key] = _OpenTransfer(
                        ts, announcement, *j1939.tp_announcement(data)
                    )
                elif ctrl == j1939.TP_CTRL_EOM_ACK:
                    confirmed = active_tp.get((ch, info.da, info.sa))
                    if confirmed is not None:
                        confirmed.data_sent = True
                elif ctrl == j1939.TP_CTRL_ABORT:
                    if (ch, info.sa, info.da) in active_tp:
                        active_tp.pop((ch, info.sa, info.da), None)
                        unit.incomplete_transfers += 1
                    if (ch, info.da, info.sa) in active_tp:
                        active_tp.pop((ch, info.da, info.sa), None)
                        peer_unit = units.get((ch, info.da))
                        if peer_unit is not None:
                            peer_unit.incomplete_transfers += 1
            elif info.pgn == j1939.PGN_TP_DT:
                tp_key = (ch, info.sa, info.da)
                transfer = active_tp.get(tp_key)
                if transfer is None:
                    unit.data_packets_without_transfer += 1
                elif reassembled is not None:
                    active_tp.pop(tp_key)
                else:
                    transfer.data_sent = True
                    if len(data) >= 2 and j1939.tp_packet_is_activity(
                        data, transfer.total_bytes, transfer.total_packets
                    ):
                        transfer.last_activity_at = ts

            if info.pgn == PGN_ACL:
                handle_acl(ch, info.sa, ts, data)
            elif info.pgn in (PGN_DM1, PGN_DM2):
                handle_dm(ch, info.sa, ts, info.pgn, data)

            if reassembled is not None:
                r_info = reassembled.j1939_info
                if r_info.pgn == PGN_ACL:
                    handle_acl(ch, r_info.sa, ts, reassembled.payload)
                elif r_info.pgn in (PGN_DM1, PGN_DM2):
                    handle_dm(ch, r_info.sa, ts, r_info.pgn, reassembled.payload)
    finally:
        rows.close()

    if report.messages():
        truncated = True
        truncation_reasons.extend(report.messages())
    rest_unread = frame_limit_hit or report.incomplete_reason is not None

    # Transfers still open at the end of the log are incomplete. At the frame limit, or in a file
    # that was cut off, the rest may follow in the unread part, unless the transfer timed out or its
    # announcement was rejected.
    if rest_unread and max_ts is not None:
        evict_shadow_tp(max_ts)
    for (ch_rem, sa_rem, _da_rem), transfer in active_tp.items():
        unit = units.get((ch_rem, sa_rem))
        if unit is None:
            continue
        if rest_unread and transfer.total_packets > 0:
            unit.transfers_open_at_frame_limit += 1
        else:
            unit.incomplete_transfers += 1
    active_tp.clear()

    # Remaining open DM1 intervals at EOF stay "last_seen" (never "cleared").
    for intervals in open_dm1.values():
        for interval in intervals.values():
            add_fault_interval(interval, None)

    origin_ts = min_ts if min_ts is not None else 0.0
    duration_s = max(0.0, (max_ts - min_ts)) if (min_ts is not None and max_ts is not None) else 0.0

    def rel(t: float | None) -> float | None:
        if t is None:
            return None
        return round(t - origin_ts, 6)

    # Sort timeline chronologically and apply bounded_timeline cap.
    raw_timeline.sort(
        key=lambda ev: (
            ev["start_time"],
            ev["channel"],
            ev["source_address"],
            ev["kind"],
            ev.get("spn") if ev.get("spn") is not None else -1,
            ev.get("fmi") if ev.get("fmi") is not None else -1,
        )
    )
    if len(raw_timeline) > bounded_timeline or timeline_cap_hit:
        truncated = True
        truncation_reasons.append(f"Timeline limited to {bounded_timeline} events.")
        raw_timeline = raw_timeline[:bounded_timeline]

    if fault_cap_hit:
        truncated = True
        truncation_reasons.append(f"Fault list limited to {bounded_faults} entries.")

    if name_history_cap_hit:
        truncated = True
        truncation_reasons.append(
            f"NAME history limited to {MAX_NAME_HISTORY_PER_UNIT} entries per unit."
        )

    if occurrence_changes_cap_hit:
        truncated = True
        truncation_reasons.append(
            f"Occurrence count history limited to {MAX_OCCURRENCE_CHANGES_PER_FAULT} changes per fault."
        )

    if malformed_cap_hit:
        truncated = True
        truncation_reasons.append(
            f"Malformed message list limited to {MAX_MALFORMED_MESSAGES} entries."
        )

    timeline_out: list[dict[str, Any]] = []
    for ev in raw_timeline:
        item = dict(ev)
        item["start_rel_s"] = rel(item["start_time"])
        item["end_rel_s"] = rel(item["end_time"])
        item["last_seen_rel_s"] = rel(item["last_seen"])
        timeline_out.append(item)

    # Count active (non-cleared) DM1, cleared DM1, and DM2 faults per unit.
    unit_active_dm1: dict[tuple[str, int], int] = {}
    unit_cleared_dm1: dict[tuple[str, int], int] = {}
    unit_dm2_faults: dict[tuple[str, int], int] = {}
    for agg in faults.values():
        u_key = (agg.channel, agg.sa)
        if agg.dm_type == "DM1":
            if agg.state == "cleared":
                unit_cleared_dm1[u_key] = unit_cleared_dm1.get(u_key, 0) + 1
            else:
                unit_active_dm1[u_key] = unit_active_dm1.get(u_key, 0) + 1
        else:
            unit_dm2_faults[u_key] = unit_dm2_faults.get(u_key, 0) + 1

    control_units_out: list[dict[str, Any]] = []
    total_incomplete = 0
    for u in sorted(units.values(), key=lambda x: (x.channel, x.sa)):
        total_incomplete += u.incomplete_transfers
        history_out = [
            {
                "name_hex": h.name_info["name_hex"],
                "raw_hex": h.name_info["raw_hex"],
                "first_seen": h.first_seen,
                "last_seen": h.last_seen,
                "first_rel_s": rel(h.first_seen),
                "last_rel_s": rel(h.last_seen),
                "claim_count": h.claim_count,
                "cannot_claim": h.cannot_claim,
                "fields": {
                    "identity_number": h.name_info["identity_number"],
                    "manufacturer_code": h.name_info["manufacturer_code"],
                    "ecu_instance": h.name_info["ecu_instance"],
                    "function_instance": h.name_info["function_instance"],
                    "function": h.name_info["function"],
                    "reserved": h.name_info["reserved"],
                    "vehicle_system": h.name_info["vehicle_system"],
                    "vehicle_system_instance": h.name_info["vehicle_system_instance"],
                    "industry_group": h.name_info["industry_group"],
                    "arbitrary_address_capable": h.name_info["arbitrary_address_capable"],
                },
            }
            for h in u.name_history
        ]
        control_units_out.append({
            "channel": u.channel,
            "source_address": u.sa,
            "sa_hex": f"0x{u.sa:02X}",
            "first_seen": u.first_seen,
            "last_seen": u.last_seen,
            "first_rel_s": rel(u.first_seen),
            "last_rel_s": rel(u.last_seen),
            "frame_count": u.frame_count,
            "dm1_seen": u.dm1_count > 0,
            "dm1_count": u.dm1_count,
            "valid_dm1_count": u.valid_dm1_count,
            "dm2_seen": u.dm2_count > 0,
            "dm2_count": u.dm2_count,
            "valid_dm2_count": u.valid_dm2_count,
            "active_fault_count": unit_active_dm1.get((u.channel, u.sa), 0),
            "cleared_fault_count": unit_cleared_dm1.get((u.channel, u.sa), 0),
            "previously_active_fault_count": unit_dm2_faults.get((u.channel, u.sa), 0),
            "incomplete_transfers": u.incomplete_transfers,
            "transfers_open_at_frame_limit": u.transfers_open_at_frame_limit,
            "data_packets_without_transfer": u.data_packets_without_transfer,
            "malformed_messages": u.malformed_messages,
            "unreadable_address_claims": u.unreadable_address_claims,
            "dm1_faults_left_out": u.dm1_faults_left_out,
            "dm2_faults_left_out": u.dm2_faults_left_out,
            "identity_known": len(u.name_history) > 0,
            "cannot_claim": u.cannot_claim,
            "has_address_conflict": u.has_address_conflict,
            "current_name": u.current_name,
            "name_history": history_out,
        })

    faults_out: list[dict[str, Any]] = []
    for agg in sorted(
        faults.values(),
        key=lambda f: (
            f.channel,
            f.sa,
            f.dm_type,
            f.first_seen,
            f.device_name_hex or "",
            f.spn if f.spn is not None else -1,
            f.fmi,
        ),
    ):
        faults_out.append({
            "channel": agg.channel,
            "source_address": agg.sa,
            "sa_hex": f"0x{agg.sa:02X}",
            "dm_type": agg.dm_type,
            "spn": agg.spn,
            "spn_name": agg.spn_name,
            "spn_ambiguous": agg.spn_ambiguous,
            "conversion_method": agg.conversion_method,
            "fmi": agg.fmi,
            "raw_dtc_hex": agg.raw_dtc_hex,
            "first_seen": agg.first_seen,
            "last_seen": agg.last_seen,
            "first_rel_s": rel(agg.first_seen),
            "last_rel_s": rel(agg.last_seen),
            "message_count": agg.message_count,
            "occurrence_count": agg.occurrence_count,
            "occurrence_changes": [
                {
                    "timestamp": chg["timestamp"],
                    "rel_s": rel(chg["timestamp"]),
                    "occurrence_count": chg["occurrence_count"],
                }
                for chg in agg.occurrence_changes
            ],
            "state": agg.state,
            "cleared_at": agg.cleared_at,
            "cleared_rel_s": rel(agg.cleared_at),
            "lamps": agg.lamps,
            "first_seen_name": agg.first_seen_name,
            "device_name_hex": agg.device_name_hex,
        })

    malformed_out = [
        {**m, "rel_s": rel(m["timestamp"])} for m in malformed_messages
    ]

    return {
        "summary": {
            "filename": filename,
            "channel_filter": channel_filter,
            "duration_s": round(duration_s, 6),
            "first_timestamp": min_ts,
            "last_timestamp": max_ts,
            "total_frames": total_frames,
            "j1939_frames": j1939_frames,
            "ignored_standard_frames": ignored_standard_frames,
            "error_frames": error_frames,
            "remote_frames": remote_frames,
            "control_unit_count": len(control_units_out),
            "dm1_message_count": dm1_message_count,
            "valid_dm1_message_count": valid_dm1_message_count,
            "dm2_message_count": dm2_message_count,
            "valid_dm2_message_count": valid_dm2_message_count,
            "acl_message_count": acl_message_count,
            "fault_count": len(faults_out),
            "incomplete_transfer_count": total_incomplete,
            "malformed_message_count": sum(u.malformed_messages for u in units.values()),
            "channels_seen": sorted(channels_seen_set),
            "truncated": truncated,
            "frame_limit_reached": frame_limit_hit,
            "truncation_reason": " ".join(truncation_reasons) if truncation_reasons else None,
            "reading": report.as_dict(),
        },
        "control_units": control_units_out,
        "faults": faults_out,
        "timeline": timeline_out,
        "malformed_messages": malformed_out,
    }
