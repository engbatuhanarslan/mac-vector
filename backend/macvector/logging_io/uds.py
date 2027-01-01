"""Strictly passive offline UDS (ISO 14229-1) + Classic CAN ISO-TP (ISO 15765-2) log viewer.

Reads previously recorded local CAN logs via recording_reader.iter_frames.
No active diagnosis, transmission, ECU access, key derivation, or security access operations.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .recording_reader import iter_frames

MAX_UDS_LOG_FILE_BYTES = 512 * 1024 * 1024  # 512 MiB
DEFAULT_MAX_FRAMES = 500_000
HARD_MAX_FRAMES = 2_000_000
DEFAULT_MAX_RECORDS = 1_000
HARD_MAX_RECORDS = 5_000
MAX_ISOTP_CLASSIC_PAYLOAD_BYTES = 4095
MAX_DISPLAY_PAYLOAD_BYTES = 256

# Strictly read-only / passive diagnostic services decoded by this viewer.
# Non-read-only or security/write services are intentionally labeled unsupported without guessing.
READ_ONLY_UDS_SERVICES: dict[int, str] = {
    0x10: "DiagnosticSessionControl",
    0x19: "ReadDTCInformation",
    0x22: "ReadDataByIdentifier",
    0x23: "ReadMemoryByAddress",
    0x2A: "ReadDataByPeriodicIdentifier",
    0x3E: "TesterPresent",
}

DIAGNOSTIC_SESSION_SUBFUNCTIONS: dict[int, str] = {
    0x01: "defaultSession",
    0x02: "programmingSession",
    0x03: "extendedDiagnosticSession",
    0x04: "safetySystemDiagnosticSession",
}

READ_DTC_SUBFUNCTIONS: dict[int, str] = {
    0x01: "reportNumberOfDTCByStatusMask",
    0x02: "reportDTCByStatusMask",
    0x04: "reportDTCSnapshotRecordByDTCNumber",
    0x06: "reportDTCExtDataRecordByDTCNumber",
    0x0A: "reportSupportedDTC",
}

TESTER_PRESENT_SUBFUNCTIONS: dict[int, str] = {
    0x00: "zeroSubFunction",
}

# Standard ISO 14229-1 identification DIDs (read-only labels only).
STANDARD_UDS_DIDS: dict[int, str] = {
    0xF186: "ActiveDiagnosticSession",
    0xF187: "VehicleManufacturerSparePartNumber",
    0xF188: "VehicleManufacturerECUSoftwareNumber",
    0xF189: "VehicleManufacturerECUSoftwareVersionNumber",
    0xF18A: "SystemSupplierIdentifier",
    0xF18B: "ECUManufacturingDate",
    0xF18C: "ECUSerialNumber",
    0xF190: "VIN",
    0xF191: "VehicleManufacturerECUHardwareNumber",
    0xF192: "SystemSupplierECUHardwareNumber",
    0xF193: "SystemSupplierECUHardwareVersionNumber",
    0xF194: "SystemSupplierECUSoftwareNumber",
    0xF195: "SystemSupplierECUSoftwareVersionNumber",
    0xF197: "SystemNameOrEngineType",
    0xF19E: "ASAM_ODXFileIdentifier",
}

# Standard ISO 14229-1 Negative Response Codes (NRCs).
STANDARD_UDS_NRCS: dict[int, str] = {
    0x10: "generalReject",
    0x11: "serviceNotSupported",
    0x12: "subFunctionNotSupported",
    0x13: "incorrectMessageLengthOrInvalidFormat",
    0x14: "responseTooLong",
    0x21: "busyRepeatRequest",
    0x22: "conditionsNotCorrect",
    0x24: "requestSequenceError",
    0x25: "noResponseFromSubnetComponent",
    0x26: "failurePreventsExecutionOfRequestedAction",
    0x31: "requestOutOfRange",
    0x33: "securityAccessDenied",
    0x35: "invalidKey",
    0x36: "exceededNumberOfAttempts",
    0x37: "requiredTimeDelayNotExpired",
    0x70: "uploadDownloadNotAccepted",
    0x71: "transferDataSuspended",
    0x72: "generalProgrammingFailure",
    0x73: "wrongBlockSequenceCounter",
    0x78: "requestCorrectlyReceived-ResponsePending",
    0x7E: "subFunctionNotSupportedInActiveSession",
    0x7F: "serviceNotSupportedInActiveSession",
}


def format_can_id_hex(arbitration_id: int, is_extended: bool) -> str:
    width = 8 if is_extended else 3
    return f"0x{arbitration_id:0{width}X}"


def _format_bounded_hex(payload: bytes) -> tuple[str, bool]:
    if len(payload) <= MAX_DISPLAY_PAYLOAD_BYTES:
        return payload.hex(" ").upper(), False
    return payload[:MAX_DISPLAY_PAYLOAD_BYTES].hex(" ").upper(), True


@dataclass
class _IsoTpSession:
    channel: str
    role: str
    direction: str
    arbitration_id: int
    is_extended: bool
    expected_len: int
    buffer: bytearray = field(default_factory=bytearray)
    next_sn: int = 1
    start_ts: float = 0.0
    last_ts: float = 0.0
    frame_count: int = 1


def _decode_uds_payload(
    *,
    role: str,
    payload: bytes,
) -> dict[str, Any]:
    """Passively decode an assembled classic CAN UDS PDU without guessing unsupported data."""
    if not payload:
        return {
            "status": "malformed",
            "record_type": "error",
            "service_id": None,
            "service_hex": None,
            "service_name": None,
            "response_sid": None,
            "subfunction": None,
            "subfunction_name": None,
            "did": None,
            "did_hex": None,
            "did_name": None,
            "dids": [],
            "nrc": None,
            "nrc_hex": None,
            "nrc_name": None,
            "summary": "Malformed UDS payload (empty)",
            "issue": "Assembled ISO-TP payload is empty.",
        }

    sid = payload[0]

    # Negative response (0x7F <req_sid> <nrc>)
    if sid == 0x7F:
        if len(payload) < 3:
            return {
                "status": "malformed",
                "record_type": "error",
                "service_id": payload[1] if len(payload) >= 2 else None,
                "service_hex": f"0x{payload[1]:02X}" if len(payload) >= 2 else None,
                "service_name": None,
                "response_sid": 0x7F,
                "subfunction": None,
                "subfunction_name": None,
                "did": None,
                "did_hex": None,
                "did_name": None,
                "dids": [],
                "nrc": None,
                "nrc_hex": None,
                "nrc_name": None,
                "summary": "Malformed Negative Response (0x7F)",
                "issue": f"Negative Response requires 3 bytes (0x7F, SID, NRC); got {len(payload)} byte(s).",
            }
        req_sid = payload[1]
        nrc = payload[2]
        svc_name = READ_ONLY_UDS_SERVICES.get(req_sid, f"Unsupported Service (0x{req_sid:02X})")
        nrc_name = STANDARD_UDS_NRCS.get(nrc, f"Unknown NRC (0x{nrc:02X})")
        extra_note = (
            f"Unexpected trailing bytes ({len(payload) - 3} extra)."
            if len(payload) > 3
            else (
                "Observed on request CAN ID."
                if role == "request"
                else None
            )
        )
        return {
            "status": "negative_response",
            "record_type": "negative_response",
            "service_id": req_sid,
            "service_hex": f"0x{req_sid:02X}",
            "service_name": svc_name,
            "response_sid": 0x7F,
            "subfunction": None,
            "subfunction_name": None,
            "did": None,
            "did_hex": None,
            "did_name": None,
            "dids": [],
            "nrc": nrc,
            "nrc_hex": f"0x{nrc:02X}",
            "nrc_name": nrc_name,
            "summary": f"NRC 0x{nrc:02X} ({nrc_name}) for {svc_name} (0x{req_sid:02X})",
            "issue": extra_note,
        }

    # Determine request vs positive response SID
    if role == "response":
        if (sid & 0x40) == 0:
            return {
                "status": "unsupported",
                "record_type": "error",
                "service_id": sid,
                "service_hex": f"0x{sid:02X}",
                "service_name": f"Unexpected Response SID (0x{sid:02X})",
                "response_sid": sid,
                "subfunction": None,
                "subfunction_name": None,
                "did": None,
                "did_hex": None,
                "did_name": None,
                "dids": [],
                "nrc": None,
                "nrc_hex": None,
                "nrc_name": None,
                "summary": f"Unexpected non-response SID 0x{sid:02X} on response ID",
                "issue": "Response ID carried a SID without the +0x40 positive response bit and not 0x7F.",
            }
        req_sid = sid - 0x40
        record_type = "positive_response"
        response_sid: int | None = sid
    else:
        req_sid = sid
        record_type = "request"
        response_sid = None

    service_name = READ_ONLY_UDS_SERVICES.get(req_sid)
    if service_name is None:
        return {
            "status": "unsupported",
            "record_type": record_type,
            "service_id": req_sid,
            "service_hex": f"0x{req_sid:02X}",
            "service_name": f"Unsupported Service (0x{req_sid:02X})",
            "response_sid": response_sid,
            "subfunction": None,
            "subfunction_name": None,
            "did": None,
            "did_hex": None,
            "did_name": None,
            "dids": [],
            "nrc": None,
            "nrc_hex": None,
            "nrc_name": None,
            "summary": f"Unsupported / non-read-only UDS service 0x{req_sid:02X} ({len(payload)} B)",
            "issue": "Service is outside the passive read-only UDS subset; raw payload preserved without guessing.",
        }

    # Decode common read-only services
    subfunction: int | None = None
    subfunction_name: str | None = None
    did: int | None = None
    did_hex: str | None = None
    did_name: str | None = None
    dids: list[str] = []
    status = "decoded"
    issue: str | None = None
    kind_label = "PosResp" if record_type == "positive_response" else "Req"

    if req_sid == 0x22:  # ReadDataByIdentifier
        if len(payload) < 3:
            status = "malformed"
            issue = f"ReadDataByIdentifier requires at least 3 bytes (SID + 2-byte DID); got {len(payload)} byte(s)."
            summary = f"{kind_label} {service_name} — malformed length ({len(payload)} B)"
        else:
            did = (payload[1] << 8) | payload[2]
            did_hex = f"0x{did:04X}"
            known_did = STANDARD_UDS_DIDS.get(did)
            did_name = known_did if known_did is not None else "Unknown / OEM DID"
            if record_type == "request":
                if (len(payload) - 1) % 2 != 0:
                    status = "malformed"
                    issue = f"ReadDataByIdentifier request has odd DID byte count ({len(payload) - 1} bytes)."
                for idx in range(1, len(payload) - 1, 2):
                    dids.append(f"0x{(payload[idx] << 8) | payload[idx + 1]:04X}")
                if len(dids) > 1:
                    summary = f"Req {service_name} ({', '.join(dids[:4])}{'…' if len(dids) > 4 else ''})"
                else:
                    summary = f"Req {service_name} {did_hex} ({did_name})"
            else:
                dids.append(did_hex)
                data_len = len(payload) - 3
                if known_did is None:
                    summary = f"PosResp {service_name} {did_hex} (Unknown / OEM DID, {data_len} B raw)"
                else:
                    summary = f"PosResp {service_name} {did_hex} ({known_did}, {data_len} B)"
    elif req_sid == 0x10:  # DiagnosticSessionControl
        if len(payload) < 2:
            status = "malformed"
            issue = f"DiagnosticSessionControl requires at least 2 bytes; got {len(payload)} byte(s)."
            summary = f"{kind_label} {service_name} — malformed length"
        else:
            subfunction = payload[1] & 0x7F
            subfunction_name = DIAGNOSTIC_SESSION_SUBFUNCTIONS.get(
                subfunction, f"Unsupported / Custom Session (0x{subfunction:02X})"
            )
            if subfunction not in DIAGNOSTIC_SESSION_SUBFUNCTIONS:
                status = "unsupported"
                issue = f"Session sub-function 0x{subfunction:02X} is OEM/custom; raw payload preserved."
            summary = f"{kind_label} {service_name} — {subfunction_name}"
    elif req_sid == 0x19:  # ReadDTCInformation
        if len(payload) < 2:
            status = "malformed"
            issue = f"ReadDTCInformation requires at least 2 bytes; got {len(payload)} byte(s)."
            summary = f"{kind_label} {service_name} — malformed length"
        else:
            subfunction = payload[1] & 0x7F
            subfunction_name = READ_DTC_SUBFUNCTIONS.get(
                subfunction, f"Unsupported / OEM Sub-function (0x{subfunction:02X})"
            )
            if subfunction not in READ_DTC_SUBFUNCTIONS:
                status = "unsupported"
                issue = f"ReadDTCInformation sub-function 0x{subfunction:02X} is not decoded; raw payload preserved."
            summary = f"{kind_label} {service_name} — {subfunction_name} ({len(payload)} B)"
    elif req_sid == 0x3E:  # TesterPresent
        if len(payload) < 2:
            status = "malformed"
            issue = f"TesterPresent requires 2 bytes; got {len(payload)} byte(s)."
            summary = f"{kind_label} {service_name} — malformed length"
        else:
            subfunction = payload[1] & 0x7F
            suppress = bool(payload[1] & 0x80) and record_type == "request"
            subfunction_name = TESTER_PRESENT_SUBFUNCTIONS.get(
                subfunction, f"Unsupported Sub-function (0x{subfunction:02X})"
            )
            if subfunction != 0x00:
                status = "unsupported"
                issue = f"Unexpected TesterPresent sub-function 0x{subfunction:02X}."
            sup_txt = " [suppressPosRsp]" if suppress else ""
            summary = f"{kind_label} {service_name} ({subfunction_name}{sup_txt})"
    else:
        # 0x23 ReadMemoryByAddress, 0x2A ReadDataByPeriodicIdentifier — service recognized, body raw
        status = "unsupported"
        issue = f"{service_name} payload format is ECU-specific; raw payload preserved without guessing."
        summary = f"{kind_label} {service_name} ({len(payload)} B raw)"

    return {
        "status": status,
        "record_type": record_type,
        "service_id": req_sid,
        "service_hex": f"0x{req_sid:02X}",
        "service_name": service_name,
        "response_sid": response_sid,
        "subfunction": subfunction,
        "subfunction_name": subfunction_name,
        "did": did,
        "did_hex": did_hex,
        "did_name": did_name,
        "dids": dids,
        "nrc": None,
        "nrc_hex": None,
        "nrc_name": None,
        "summary": summary,
        "issue": issue,
    }


def inspect_uds_log(
    path: Path,
    *,
    filename: str,
    channel: str,
    request_id: int,
    response_id: int,
    is_extended: bool = False,
    max_frames: int = DEFAULT_MAX_FRAMES,
    max_records: int = DEFAULT_MAX_RECORDS,
) -> dict[str, Any]:
    """Passively scan a local CAN log file and decode classic CAN ISO-TP UDS records."""
    clean_channel = channel.strip()
    if not clean_channel:
        raise ValueError("Channel must be a non-empty string.")

    max_id = 0x1FFFFFFF if is_extended else 0x7FF
    if not (0 <= request_id <= max_id):
        raise ValueError(
            f"Request ID 0x{request_id:X} is out of range for "
            f"{'29-bit extended' if is_extended else '11-bit standard'} CAN."
        )
    if not (0 <= response_id <= max_id):
        raise ValueError(
            f"Response ID 0x{response_id:X} is out of range for "
            f"{'29-bit extended' if is_extended else '11-bit standard'} CAN."
        )
    if request_id == response_id:
        raise ValueError("Request ID and Response ID must be distinct.")

    bounded_frames = max(1, min(int(max_frames), HARD_MAX_FRAMES))
    bounded_records = max(1, min(int(max_records), HARD_MAX_RECORDS))

    if path.stat().st_size > MAX_UDS_LOG_FILE_BYTES:
        raise ValueError(f"Recording '{filename}' exceeds the 512 MiB passive UDS inspection limit.")

    records: list[dict[str, Any]] = []
    active_sessions: dict[tuple[str, str, str], _IsoTpSession] = {}

    scanned_frames = 0
    matched_frames = 0
    ignored_channel_frames = 0
    ignored_other_id_frames = 0
    skipped_non_classic_frames = 0
    skipped_error_or_remote_frames = 0
    flow_control_frames = 0

    truncated = False
    truncation_reason: str | None = None
    log_start_ts: float | None = None

    counts = {
        "decoded": 0,
        "negative_response": 0,
        "unsupported": 0,
        "malformed": 0,
        "incomplete": 0,
    }

    def emit_record(
        *,
        timestamp: float,
        end_timestamp: float,
        role: str,
        direction: str,
        arbitration_id: int,
        isotp_type: str,
        frame_count: int,
        payload: bytes,
        decoded: dict[str, Any],
    ) -> bool:
        nonlocal truncated, truncation_reason
        if len(records) >= bounded_records:
            truncated = True
            if truncation_reason is None:
                truncation_reason = f"Output limited to {bounded_records} UDS records."
            return False
        payload_hex, payload_truncated = _format_bounded_hex(payload)
        rel_t = round(max(0.0, timestamp - (log_start_ts if log_start_ts is not None else timestamp)), 6)
        status = decoded["status"]
        if status in counts:
            counts[status] += 1
        records.append({
            "index": len(records) + 1,
            "timestamp": timestamp,
            "end_timestamp": end_timestamp,
            "relative_time": rel_t,
            "channel": clean_channel,
            "direction": direction,
            "role": role,
            "arbitration_id": arbitration_id,
            "id_hex": format_can_id_hex(arbitration_id, is_extended),
            "is_extended": is_extended,
            "isotp_type": isotp_type,
            "frame_count": frame_count,
            "status": status,
            "record_type": decoded["record_type"],
            "service_id": decoded["service_id"],
            "service_hex": decoded["service_hex"],
            "service_name": decoded["service_name"],
            "response_sid": decoded["response_sid"],
            "subfunction": decoded["subfunction"],
            "subfunction_name": decoded["subfunction_name"],
            "did": decoded["did"],
            "did_hex": decoded["did_hex"],
            "did_name": decoded["did_name"],
            "dids": decoded["dids"],
            "nrc": decoded["nrc"],
            "nrc_hex": decoded["nrc_hex"],
            "nrc_name": decoded["nrc_name"],
            "summary": decoded["summary"],
            "issue": decoded["issue"],
            "payload_length": len(payload),
            "payload_hex": payload_hex,
            "payload_truncated": payload_truncated,
        })
        return True

    def make_error_decoded(status: str, summary: str, issue: str) -> dict[str, Any]:
        return {
            "status": status,
            "record_type": "error",
            "service_id": None,
            "service_hex": None,
            "service_name": None,
            "response_sid": None,
            "subfunction": None,
            "subfunction_name": None,
            "did": None,
            "did_hex": None,
            "did_name": None,
            "dids": [],
            "nrc": None,
            "nrc_hex": None,
            "nrc_name": None,
            "summary": summary,
            "issue": issue,
        }

    def flush_incomplete(stream_key: tuple[str, str, str], reason: str) -> bool:
        session = active_sessions.pop(stream_key, None)
        if session is None:
            return True
        partial = bytes(session.buffer)
        return emit_record(
            timestamp=session.start_ts,
            end_timestamp=session.last_ts,
            role=session.role,
            direction=session.direction,
            arbitration_id=session.arbitration_id,
            isotp_type="multi_frame",
            frame_count=session.frame_count,
            payload=partial,
            decoded=make_error_decoded(
                "incomplete",
                f"Incomplete ISO-TP multi-frame ({len(partial)}/{session.expected_len} B)",
                f"{reason} (received {len(partial)} of {session.expected_len} bytes across {session.frame_count} frame(s)).",
            ),
        )

    rows, report = iter_frames(path)
    try:
        for frame in rows:
            if scanned_frames >= bounded_frames:
                truncated = True
                truncation_reason = f"Scan limited to {bounded_frames} CAN frames."
                break
            scanned_frames += 1

            ts = float(frame["timestamp"])
            if log_start_ts is None:
                log_start_ts = ts

            if frame["channel"] != clean_channel:
                ignored_channel_frames += 1
                continue

            arb = int(frame["arbitration_id"])
            if bool(frame["is_extended"]) != is_extended or arb not in (request_id, response_id):
                ignored_other_id_frames += 1
                continue

            if frame["is_error"] or frame["is_remote"]:
                skipped_error_or_remote_frames += 1
                continue

            data: bytes = frame["data"]
            if frame["is_fd"] or len(data) > 8:
                skipped_non_classic_frames += 1
                continue

            matched_frames += 1
            role = "request" if arb == request_id else "response"
            direction = str(frame.get("direction") or "Rx")
            stream_key = (clean_channel, role, direction)

            if len(data) == 0:
                if not emit_record(
                    timestamp=ts,
                    end_timestamp=ts,
                    role=role,
                    direction=direction,
                    arbitration_id=arb,
                    isotp_type="unknown",
                    frame_count=1,
                    payload=b"",
                    decoded=make_error_decoded(
                        "malformed",
                        "Malformed ISO-TP frame (0 bytes)",
                        "CAN frame has empty payload; ISO-TP requires at least 1 PCI byte.",
                    ),
                ):
                    break
                continue

            pci_type = (data[0] >> 4) & 0x0F

            if pci_type == 0x0:
                # Single Frame (SF)
                if not flush_incomplete(stream_key, "Multi-frame sequence interrupted by Single Frame"):
                    break
                sf_dl = data[0] & 0x0F
                if sf_dl == 0 or sf_dl > 7 or len(data) < 1 + sf_dl:
                    if not emit_record(
                        timestamp=ts,
                        end_timestamp=ts,
                        role=role,
                        direction=direction,
                        arbitration_id=arb,
                        isotp_type="single_frame",
                        frame_count=1,
                        payload=data,
                        decoded=make_error_decoded(
                            "malformed",
                            f"Malformed ISO-TP Single Frame (SF_DL={sf_dl}, DLC={len(data)})",
                            f"Classic CAN Single Frame requires SF_DL 1..7 and DLC >= 1 + SF_DL (got SF_DL={sf_dl}, DLC={len(data)}).",
                        ),
                    ):
                        break
                    continue
                uds_pdu = data[1 : 1 + sf_dl]
                decoded = _decode_uds_payload(role=role, payload=uds_pdu)
                if not emit_record(
                    timestamp=ts,
                    end_timestamp=ts,
                    role=role,
                    direction=direction,
                    arbitration_id=arb,
                    isotp_type="single_frame",
                    frame_count=1,
                    payload=uds_pdu,
                    decoded=decoded,
                ):
                    break

            elif pci_type == 0x1:
                # First Frame (FF)
                if not flush_incomplete(stream_key, "Multi-frame sequence interrupted by new First Frame"):
                    break
                if len(data) < 8:
                    if not emit_record(
                        timestamp=ts,
                        end_timestamp=ts,
                        role=role,
                        direction=direction,
                        arbitration_id=arb,
                        isotp_type="first_frame",
                        frame_count=1,
                        payload=data,
                        decoded=make_error_decoded(
                            "malformed",
                            f"Malformed ISO-TP First Frame (DLC={len(data)})",
                            f"Classic CAN First Frame requires 8 bytes; got {len(data)} byte(s).",
                        ),
                    ):
                        break
                    continue
                ff_dl = ((data[0] & 0x0F) << 8) | data[1]
                if ff_dl == 0:
                    if not emit_record(
                        timestamp=ts,
                        end_timestamp=ts,
                        role=role,
                        direction=direction,
                        arbitration_id=arb,
                        isotp_type="first_frame",
                        frame_count=1,
                        payload=data,
                        decoded=make_error_decoded(
                            "malformed",
                            "Unsupported ISO-TP First Frame escape length (FF_DL=0)",
                            "Classic CAN ISO-TP viewer supports 12-bit FF_DL (8..4095 bytes); FF_DL=0 extended length is unsupported.",
                        ),
                    ):
                        break
                    continue
                if ff_dl < 8 or ff_dl > MAX_ISOTP_CLASSIC_PAYLOAD_BYTES:
                    if not emit_record(
                        timestamp=ts,
                        end_timestamp=ts,
                        role=role,
                        direction=direction,
                        arbitration_id=arb,
                        isotp_type="first_frame",
                        frame_count=1,
                        payload=data,
                        decoded=make_error_decoded(
                            "malformed",
                            f"Malformed ISO-TP First Frame (FF_DL={ff_dl})",
                            f"Classic CAN First Frame length must be 8..4095 bytes; got {ff_dl}.",
                        ),
                    ):
                        break
                    continue
                active_sessions[stream_key] = _IsoTpSession(
                    channel=clean_channel,
                    role=role,
                    direction=direction,
                    arbitration_id=arb,
                    is_extended=is_extended,
                    expected_len=ff_dl,
                    buffer=bytearray(data[2:8]),
                    next_sn=1,
                    start_ts=ts,
                    last_ts=ts,
                    frame_count=1,
                )

            elif pci_type == 0x2:
                # Consecutive Frame (CF)
                sn = data[0] & 0x0F
                session = active_sessions.get(stream_key)
                if session is None:
                    if not emit_record(
                        timestamp=ts,
                        end_timestamp=ts,
                        role=role,
                        direction=direction,
                        arbitration_id=arb,
                        isotp_type="consecutive_frame",
                        frame_count=1,
                        payload=data,
                        decoded=make_error_decoded(
                            "malformed",
                            f"Orphan ISO-TP Consecutive Frame (SN={sn})",
                            f"Received Consecutive Frame SN={sn} without an active First Frame on this channel/direction.",
                        ),
                    ):
                        break
                    continue

                if sn != session.next_sn:
                    active_sessions.pop(stream_key, None)
                    partial = bytes(session.buffer)
                    if not emit_record(
                        timestamp=session.start_ts,
                        end_timestamp=ts,
                        role=session.role,
                        direction=session.direction,
                        arbitration_id=session.arbitration_id,
                        isotp_type="multi_frame",
                        frame_count=session.frame_count + 1,
                        payload=partial,
                        decoded=make_error_decoded(
                            "malformed",
                            f"ISO-TP sequence error (expected SN {session.next_sn}, got SN {sn})",
                            f"Consecutive Frame sequence mismatch: expected SN {session.next_sn}, got SN {sn} after {len(partial)}/{session.expected_len} bytes.",
                        ),
                    ):
                        break
                    continue

                remaining = session.expected_len - len(session.buffer)
                take = min(7, remaining)
                if len(data) - 1 < take:
                    active_sessions.pop(stream_key, None)
                    partial = bytes(session.buffer)
                    if not emit_record(
                        timestamp=session.start_ts,
                        end_timestamp=ts,
                        role=session.role,
                        direction=session.direction,
                        arbitration_id=session.arbitration_id,
                        isotp_type="multi_frame",
                        frame_count=session.frame_count + 1,
                        payload=partial,
                        decoded=make_error_decoded(
                            "malformed",
                            f"Truncated ISO-TP Consecutive Frame (SN={sn})",
                            f"Consecutive Frame SN={sn} needed {take} data byte(s) for remaining payload, got {len(data) - 1}.",
                        ),
                    ):
                        break
                    continue

                session.buffer.extend(data[1 : 1 + take])
                session.next_sn = (session.next_sn + 1) & 0x0F
                session.frame_count += 1
                session.last_ts = ts

                if len(session.buffer) >= session.expected_len:
                    active_sessions.pop(stream_key, None)
                    uds_pdu = bytes(session.buffer[: session.expected_len])
                    decoded = _decode_uds_payload(role=session.role, payload=uds_pdu)
                    if not emit_record(
                        timestamp=session.start_ts,
                        end_timestamp=session.last_ts,
                        role=session.role,
                        direction=session.direction,
                        arbitration_id=session.arbitration_id,
                        isotp_type="multi_frame",
                        frame_count=session.frame_count,
                        payload=uds_pdu,
                        decoded=decoded,
                    ):
                        break

            elif pci_type == 0x3:
                # Flow Control (FC) — does not interrupt active sessions on the opposite or same ID
                fs = data[0] & 0x0F
                if len(data) < 3 or fs > 2:
                    if not emit_record(
                        timestamp=ts,
                        end_timestamp=ts,
                        role=role,
                        direction=direction,
                        arbitration_id=arb,
                        isotp_type="flow_control",
                        frame_count=1,
                        payload=data,
                        decoded=make_error_decoded(
                            "malformed",
                            f"Malformed ISO-TP Flow Control (FS=0x{fs:X}, DLC={len(data)})",
                            f"Flow Control requires >=3 bytes and FS in 0..2; got FS=0x{fs:X}, DLC={len(data)}.",
                        ),
                    ):
                        break
                else:
                    flow_control_frames += 1

            else:
                if not emit_record(
                    timestamp=ts,
                    end_timestamp=ts,
                    role=role,
                    direction=direction,
                    arbitration_id=arb,
                    isotp_type="unknown",
                    frame_count=1,
                    payload=data,
                    decoded=make_error_decoded(
                        "malformed",
                        f"Invalid ISO-TP PCI type (0x{pci_type:X})",
                        f"PCI nibble 0x{pci_type:X} is not a valid ISO 15765-2 frame type (expected 0x0..0x3).",
                    ),
                ):
                    break
    finally:
        rows.close()

    # Flush any incomplete multi-frame sequences remaining at EOF / scan cap
    if active_sessions:
        pending_keys = sorted(active_sessions.keys(), key=lambda k: active_sessions[k].start_ts)
        reason = (
            "Multi-frame sequence incomplete at scan frame limit"
            if truncated and truncation_reason and "frame" in truncation_reason.lower()
            else "Multi-frame sequence incomplete at end of log"
        )
        for key in pending_keys:
            if not flush_incomplete(key, reason):
                break

    extra: dict[str, Any] = {}
    if report is not None:
        extra["reading"] = report.as_dict()
        if messages := report.messages():
            truncated = True
            truncation_reason = " ".join([*([truncation_reason] if truncation_reason else []), *messages])

    return {
        **extra,
        "filename": filename,
        "channel": clean_channel,
        "request_id": request_id,
        "request_id_hex": format_can_id_hex(request_id, is_extended),
        "response_id": response_id,
        "response_id_hex": format_can_id_hex(response_id, is_extended),
        "is_extended": is_extended,
        "truncated": truncated,
        "truncation_reason": truncation_reason,
        "limits": {
            "max_frames": bounded_frames,
            "max_records": bounded_records,
        },
        "summary": {
            "scanned_frames": scanned_frames,
            "matched_frames": matched_frames,
            "ignored_channel_frames": ignored_channel_frames,
            "ignored_other_id_frames": ignored_other_id_frames,
            "skipped_non_classic_frames": skipped_non_classic_frames,
            "skipped_error_or_remote_frames": skipped_error_or_remote_frames,
            "flow_control_frames": flow_control_frames,
            "total_records": len(records),
            "decoded_count": counts["decoded"],
            "negative_response_count": counts["negative_response"],
            "unsupported_count": counts["unsupported"],
            "malformed_count": counts["malformed"],
            "incomplete_count": counts["incomplete"],
        },
        "records": records,
    }
