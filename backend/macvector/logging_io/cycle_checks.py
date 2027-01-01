"""Compare the received messages of a recording with the cycle times in the loaded DBC files.

Passive: it only looks at frames that the traffic analysis has already read.
"""

from __future__ import annotations

from array import array
from dataclasses import dataclass, field
import math
from statistics import median
from typing import Any

from ..dbc.engine import DbcEngine, LoadedDbc
from ..j1939 import decoder as j1939

DEFAULT_CYCLE_TOLERANCE_PCT = 20.0
MAX_CYCLE_TOLERANCE_PCT = 1_000.0
MIN_CYCLE_FRAMES = 3
MAX_CYCLE_STREAMS = 4_096
# Text logs store microseconds. An interval exactly on the limit must not become late by rounding.
TIMESTAMP_SLACK_MS = 0.002
# A larger step back is a clock restart or a bad timestamp, not frames stored in another order.
MAX_REORDER_S = 1.0

CYCLE_TIME_NOTE = (
    "The cycle time in the DBC is a design value, not a measurement. "
    "Only intervals that are too long are reported, not messages that come too often."
)

REASONS = {
    "never_seen": "The DBC defines a cycle time, but the message was not received in this recording. "
                  "The DBC may belong to another network.",
    "no_cycle_time": "The DBC defines no cycle time for this message.",
    "event_message": "The DBC says that this message is sent on an event or only while active.",
    "too_few_frames": "Fewer than three frames with different times were received.",
    "time_jumps_back": "The time in the recording jumps back on this channel, so intervals are not reliable.",
    "relative_times": "The times in the recording are relative to the previous event, so intervals are not known.",
    "split_by_pauses": "Recording pauses split the frames, so fewer than two intervals could be measured.",
    "sent_only": "The recording contains this message only as sent (Tx), not as received.",
    "seen_with_other_id": "Only another CAN ID with the same PGN was received, "
                          "and the DBC does not say that the message is J1939.",
    "channel_not_recorded": "The recording has no frames of this channel.",
    "recording_incomplete": "The recording is cut off, so the message can be in the lost part.",
    "lines_skipped": "Damaged lines of the recording were skipped, and the message can be in one of them.",
    "recording_not_fully_read": "Only a part of the recording was read, so the message can be in the rest.",
}

_RESULT_ORDER = {"late": 0, "missing": 1, "not_checked": 2, "within_limits": 3}


def validate_cycle_tolerance(value: float) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not 0 <= value <= MAX_CYCLE_TOLERANCE_PCT:
        raise ValueError(f"cycle_tolerance_pct must be between 0 and {MAX_CYCLE_TOLERANCE_PCT:g}.")
    return float(value)


def lookup_dbc_message(
    dbc_engine: DbcEngine | None,
    channel_dbc_ids: dict[str, list[str]] | None,
    channel: str,
    arbitration_id: int,
    is_extended: bool,
) -> tuple[str, Any] | None:
    """Return (DBC id, message) for a CAN ID. The first DBC of the channel that knows it wins."""
    if dbc_engine is None or not channel_dbc_ids:
        return None
    ids = channel_dbc_ids.get(channel)
    if not ids:
        return None
    pgn = j1939.extract_pgn_from_dbc_frame_id(arbitration_id) if is_extended else None
    for dbc_id in ids:
        loaded = dbc_engine.get_loaded(dbc_id)
        if loaded is None:
            continue
        msg = loaded.frame_index.get(arbitration_id)
        if msg is not None and bool(msg.is_extended_frame) != is_extended:
            msg = None
        if msg is None and pgn is not None:
            msg = loaded.pgn_index.get(pgn)
        if msg is not None:
            return dbc_id, msg
    return None


def _is_j1939(loaded: LoadedDbc, msg: Any) -> bool:
    """True when the message (VFrameFormat) or the whole DBC file (ProtocolType) says J1939."""
    if not msg.is_extended_frame:
        return False
    if msg.protocol == "j1939":
        return True
    own, file = getattr(msg, "dbc", None), getattr(loaded.db, "dbc", None)
    if file is None or (own is not None and "VFrameFormat" in (own.attributes or {})):
        return False
    protocol = (file.attributes or {}).get("ProtocolType")
    if protocol is not None:
        return str(protocol.value).upper() == "J1939"
    definition = (file.attribute_definitions or {}).get("ProtocolType")
    return definition is not None and str(definition.default_value).upper() == "J1939"


def _expected_ms(msg: Any) -> float | None:
    value = msg.cycle_time
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value <= 0:
        return None
    return float(value)


def _uses_default_cycle_time(msg: Any) -> bool:
    """True when the message has no value of its own and takes the default of the DBC file."""
    dbc = getattr(msg, "dbc", None)
    return dbc is not None and "GenMsgCycleTime" not in (dbc.attributes or {})


def _is_event_message(msg: Any) -> bool:
    """True when the DBC send type gives no fixed cycle, for example "spontaneous" or "cyclicIfActive".

    "cyclicAndSpontaneous" still has an upper limit, so it is checked. An unknown type says nothing.
    """
    kind = "".join(c for c in str(msg.send_type or "").lower() if c.isalnum())
    if "ifactive" in kind:
        return True
    if "cyclic" in kind or "periodic" in kind:
        return False
    return any(word in kind for word in ("spontan", "event", "trigger", "onchange", "onwrite", "onrequest"))


@dataclass
class _Stream:
    channel: str
    dbc_id: str
    msg: Any
    arbitration_id: int
    is_extended: bool
    pgn: int | None = None
    source_address: int | None = None
    destination_address: int | None = None
    times: array = field(default_factory=lambda: array("d"))
    # (recording block, index of its first entry in times)
    blocks: list[tuple[int, int]] = field(default_factory=list)

    def times_by_block(self) -> dict[int, list[float]]:
        """Sorting puts a frame that was stored late back into its place.

        Without it, the place where the frame belongs would look like a gap.
        """
        ends = [start for _, start in self.blocks[1:]] + [len(self.times)]
        return {
            block: sorted(self.times[start:end]) for (block, start), end in zip(self.blocks, ends)
        }


@dataclass
class _ChannelTime:
    latest: float
    jumped_back: bool = False
    # First and last receive time of each recording block.
    blocks: dict[int, tuple[float, float]] = field(default_factory=dict)


class CycleChecker:
    """Collects the receive times of DBC messages. Feed every frame once, in file order.

    Frames with a different ``block`` have a recording pause between them. Such a pause is no interval.
    """

    def __init__(
        self,
        *,
        channel_dbc_ids: dict[str, list[str]] | None,
        dbc_engine: DbcEngine | None,
        channel_filter: str | None,
        tolerance_pct: float,
    ) -> None:
        self.tolerance_pct = validate_cycle_tolerance(tolerance_pct)
        self._engine = dbc_engine
        self._dbc_ids = {
            ch: ids
            for ch, all_ids in (channel_dbc_ids or {}).items()
            if channel_filter is None or ch == channel_filter
            if dbc_engine is not None
            and (ids := [i for i in dict.fromkeys(all_ids) if dbc_engine.get_loaded(i) is not None])
        }
        # Frame IDs of the J1939 messages in each DBC.
        self._j1939_ids = {
            i: {m.frame_id for m in self._messages(i) if _is_j1939(dbc_engine.get_loaded(i), m)}
            for ids in self._dbc_ids.values() for i in ids
        }
        self._j1939_channels = {
            ch for ch, ids in self._dbc_ids.items() if any(self._j1939_ids[i] for i in ids)
        }
        self._reassembler = j1939.J1939TransportReassembler()
        self._by_id: dict[tuple[str, int, bool], _Stream | None] = {}
        self._streams: dict[tuple, _Stream] = {}
        self._time: dict[str, _ChannelTime] = {}
        self._rx_ids: set[tuple[str, int, bool]] = set()
        self._tx_ids: set[tuple[str, int, bool]] = set()
        self._stream_limit_reached = False

    def _messages(self, dbc_id: str) -> list[Any]:
        loaded = self._engine.get_loaded(dbc_id) if self._engine is not None else None
        return list(loaded.frame_index.values()) if loaded is not None else []

    def feed(self, frame: dict[str, Any], block: int = 0) -> None:
        ch = frame["channel"]
        if ch not in self._dbc_ids or frame["is_error"] or frame["is_remote"]:
            return
        arb, ext, ts = frame["arbitration_id"], bool(frame["is_extended"]), frame["timestamp"]
        received = frame["direction"] != "Tx"
        if received:
            clock = self._time.get(ch)
            if clock is None:
                clock = self._time[ch] = _ChannelTime(ts)
            elif ts > clock.latest:
                clock.latest = ts
            elif ts < clock.latest - MAX_REORDER_S:
                clock.jumped_back = True
            first, last = clock.blocks.get(block, (ts, ts))
            clock.blocks[block] = (min(first, ts), max(last, ts))
        self._record(ch, arb, ext, ts, received, block)

        # A J1939 message of more than 8 bytes is never on the bus under its own PGN.
        if ext and ch in self._j1939_channels and (arb >> 16) & 0xFF in (0xEB, 0xEC):
            _, whole = self._reassembler.feed(ch, ts, arb, frame["data"])
            if whole is not None:
                self._record(ch, whole.synthetic_can_id, True, ts, received, block)

    def _record(self, ch: str, arb: int, ext: bool, ts: float, received: bool, block: int) -> None:
        key = (ch, arb, ext)
        if not received:
            self._tx_ids.add(key)
            return
        if key in self._by_id:
            stream = self._by_id[key]
        else:
            self._rx_ids.add(key)
            stream = self._by_id[key] = self._open_stream(ch, arb, ext)
        if stream is not None:
            if not stream.blocks or stream.blocks[-1][0] != block:
                stream.blocks.append((block, len(stream.times)))
            stream.times.append(ts)

    def _open_stream(self, ch: str, arb: int, ext: bool) -> _Stream | None:
        found = lookup_dbc_message(self._engine, self._dbc_ids, ch, arb, ext)
        if found is None:
            return None
        dbc_id, msg = found
        if msg.frame_id in self._j1939_ids[dbc_id]:
            # The priority can change, so the CAN ID alone does not identify the sender's message.
            info = j1939.decode_j1939_id(arb)
            da = info.da if info.pdu_format == "PDU1" else None
            stream = _Stream(ch, dbc_id, msg, arb, ext, info.pgn, info.sa, da)
            key: tuple = (ch, info.pgn, info.sa, da)
        elif msg.frame_id != arb:
            return None  # Matched by PGN only, in a DBC that does not say J1939.
        else:
            stream = _Stream(ch, dbc_id, msg, arb, ext)
            key = (ch, arb, ext)
        if key not in self._streams:
            if len(self._streams) >= MAX_CYCLE_STREAMS:
                self._stream_limit_reached = True
                return None
            self._streams[key] = stream
        return self._streams[key]

    def result(
        self, *, origin: float | None, channels_seen: set[str], unread_reason: str | None = None,
        lines_skipped: bool = False, relative_times: bool = False,
    ) -> dict[str, Any]:
        """Build the result. ``unread_reason`` says why a message can be in a part that was not read."""
        items = [self._check_stream(s, origin, relative_times) for s in self._streams.values()]
        channels = []
        for ch in self._dbc_ids:
            defined, unseen = self._unseen_messages(ch)
            channels.append({
                "channel": ch,
                "dbc_message_count": defined,
                "dbc_messages_received": defined - len(unseen),
            })
            for dbc_id, msg, reason in unseen:
                if _expected_ms(msg) is None:
                    continue
                if _is_event_message(msg):
                    reason = "event_message"
                elif reason == "never_seen":
                    if ch not in channels_seen:
                        reason = "channel_not_recorded"
                    if unread_reason is not None:
                        reason = unread_reason
                is_j1939 = msg.frame_id in self._j1939_ids[dbc_id]
                info = j1939.decode_j1939_id(msg.frame_id) if is_j1939 else None
                item = self._item(_Stream(
                    ch, dbc_id, msg, msg.frame_id, bool(msg.is_extended_frame),
                    info.pgn if info else None,
                ))
                items.append(self._finish(item, "missing" if reason == "never_seen" else "not_checked", reason))

        items.sort(key=lambda i: (
            _RESULT_ORDER[i["result"]],
            -(i["longest_interval_ms"] / i["expected_ms"]) if i["result"] == "late" else 0.0,
            i["channel"], i["arbitration_id"], i["is_extended"],
        ))
        counts = dict.fromkeys(_RESULT_ORDER, 0)
        for item in items:
            counts[item["result"]] += 1
        return {
            "tolerance_pct": self.tolerance_pct,
            "note": CYCLE_TIME_NOTE,
            "dbc_loaded": bool(self._dbc_ids),
            "stream_limit_reached": self._stream_limit_reached,
            # A frame in a skipped line leaves a gap that was not on the bus.
            "late_uncertain": lines_skipped and counts["late"] > 0,
            "counts": counts,
            "channels": channels,
            "messages": items,
        }

    def _unseen_messages(self, ch: str) -> tuple[int, list[tuple[str, Any, str]]]:
        """Count the DBC messages of a channel and list those that were not received, with the reason."""
        resolved = {(s.dbc_id, s.msg.frame_id) for s in self._streams.values() if s.channel == ch}
        rx = {(arb, ext) for c, arb, ext in self._rx_ids if c == ch}
        tx = {(arb, ext) for c, arb, ext in self._tx_ids if c == ch}
        rx_pgn_sa = {_pgn_sa(arb) for arb, ext in rx if ext}
        tx_pgn_sa = {_pgn_sa(arb) for arb, ext in tx if ext}
        rx_pgns = {pgn for pgn, _ in rx_pgn_sa}
        tx_pgns = {pgn for pgn, _ in tx_pgn_sa}

        defined = 0
        unseen: list[tuple[str, Any, str]] = []
        earlier_ids: set[tuple[int, bool]] = set()
        earlier_pgns: set[int] = set()
        for dbc_id in self._dbc_ids[ch]:
            messages = self._messages(dbc_id)
            pgn_uses: dict[int, int] = {}
            for msg in messages:
                if msg.frame_id in self._j1939_ids[dbc_id]:
                    pgn = _pgn_sa(msg.frame_id)[0]
                    pgn_uses[pgn] = pgn_uses.get(pgn, 0) + 1
            for msg in messages:
                ext = bool(msg.is_extended_frame)
                key = (msg.frame_id, ext)
                pgn_sa = _pgn_sa(msg.frame_id)
                is_j1939 = msg.frame_id in self._j1939_ids[dbc_id]
                # An earlier DBC of the channel already describes these frames.
                if key in earlier_ids or (ext and pgn_sa[0] in earlier_pgns):
                    continue
                defined += 1
                if (dbc_id, msg.frame_id) in resolved or key in rx or (is_j1939 and pgn_sa in rx_pgn_sa):
                    continue
                sent = key in tx or (is_j1939 and (
                    pgn_sa in tx_pgn_sa or (pgn_uses[pgn_sa[0]] == 1 and pgn_sa[0] in tx_pgns)
                ))
                if sent:
                    reason = "sent_only"
                elif ext and not is_j1939 and pgn_sa[0] in rx_pgns:
                    reason = "seen_with_other_id"
                else:
                    reason = "never_seen"
                unseen.append((dbc_id, msg, reason))
            earlier_ids.update((m.frame_id, bool(m.is_extended_frame)) for m in messages)
            earlier_pgns.update(pgn_uses)
        return defined, unseen

    def _item(self, s: _Stream) -> dict[str, Any]:
        expected = _expected_ms(s.msg)
        loaded = self._engine.get_loaded(s.dbc_id) if self._engine is not None else None
        return {
            "channel": s.channel,
            "message_name": s.msg.name,
            "dbc_filename": loaded.filename if loaded is not None else None,
            "arbitration_id": s.arbitration_id,
            "id_hex": f"0x{s.arbitration_id:0{8 if s.is_extended else 3}X}",
            "is_extended": s.is_extended,
            "pgn": s.pgn,
            "source_address": s.source_address,
            "destination_address": s.destination_address,
            "expected_ms": expected,
            "expected_is_dbc_default": expected is not None and _uses_default_cycle_time(s.msg),
            "limit_ms": None if expected is None else round(expected * (1 + self.tolerance_pct / 100), 3),
            "frame_count": len(s.times),
            "median_interval_ms": None,
            "longest_interval_ms": None,
            "late_interval_count": None,
            "first_late": None,
            "worst_late": None,
            "silent_at_end_ms": None,
        }

    @staticmethod
    def _finish(item: dict[str, Any], result: str, reason: str | None = None) -> dict[str, Any]:
        return {**item, "result": result, "reason": reason, "reason_text": REASONS[reason] if reason else None}

    def _check_stream(self, s: _Stream, origin: float | None, relative_times: bool) -> dict[str, Any]:
        item = self._item(s)
        clock = self._time[s.channel]
        if clock.jumped_back and not relative_times:
            return self._finish(item, "not_checked", "time_jumps_back")

        blocks = {} if relative_times else s.times_by_block()
        intervals = [
            (ms, end)
            for times in blocks.values()
            for start, end in zip(times, times[1:])
            if (ms := (end - start) * 1000.0) > 0.0
        ]
        if intervals:
            item["median_interval_ms"] = round(median(ms for ms, _ in intervals), 3)
            item["longest_interval_ms"] = round(max(ms for ms, _ in intervals), 3)
        expected = _expected_ms(s.msg)
        if expected is None:
            return self._finish(item, "not_checked", "no_cycle_time")
        if _is_event_message(s.msg):
            return self._finish(item, "not_checked", "event_message")
        if relative_times:
            return self._finish(item, "not_checked", "relative_times")
        if len(intervals) < MIN_CYCLE_FRAMES - 1:
            split = len(blocks) > 1 and len(set(s.times)) >= MIN_CYCLE_FRAMES
            return self._finish(item, "not_checked", "split_by_pauses" if split else "too_few_frames")

        limit = expected * (1 + self.tolerance_pct / 100) + TIMESTAMP_SLACK_MS
        # A message that stops while its channel goes on has no closing frame, but it is late too.
        # The same is true after a pause, while the channel is active and the message is not back.
        silences, returns = [], []
        first_block = s.blocks[0][0]
        for block, (first, last) in clock.blocks.items():
            times = blocks.get(block, [first])
            if block >= first_block and (silence := (last - times[-1]) * 1000.0) > limit:
                silences.append((silence, last))
            if block > first_block and (wait := (times[0] - first) * 1000.0) > limit:
                returns.append((wait, times[0]))
        if silences:
            item["silent_at_end_ms"] = round(max(ms for ms, _ in silences), 3)
        if silences or returns:
            intervals = sorted(intervals + silences + returns, key=lambda pair: pair[1])
            item["longest_interval_ms"] = round(max(ms for ms, _ in intervals), 3)
        late = [pair for pair in intervals if pair[0] > limit]
        item["late_interval_count"] = len(late)
        if not late:
            return self._finish(item, "within_limits")

        def moment(pair: tuple[float, float]) -> dict[str, float]:
            return {
                "timestamp": pair[1],
                "relative_time": round(pair[1] - (origin if origin is not None else pair[1]), 6),
                "interval_ms": round(pair[0], 3),
            }

        item["first_late"] = moment(late[0])
        item["worst_late"] = moment(max(late, key=lambda pair: pair[0]))
        return self._finish(item, "late")


def _pgn_sa(arbitration_id: int) -> tuple[int, int]:
    return j1939.extract_pgn_from_dbc_frame_id(arbitration_id), arbitration_id & 0xFF
