use pyo3::exceptions::PyValueError;
use pyo3::intern;
use pyo3::prelude::*;
use pyo3::types::{PyAny, PyBool, PyDict, PyFloat, PyInt, PyList, PySequence, PyString, PyTuple};
use serde::ser::{Serialize, SerializeMap, SerializeSeq, Serializer};
use std::io::Write;

/// Finite-safe JSON scalar preserving exact Python int vs float vs bool distinction.
#[derive(Debug, Clone)]
pub(crate) enum WsScalar {
    Null,
    Bool(bool),
    Int(i64),
    Uint(u64),
    Float(f64),
    Str(String),
}

impl WsScalar {
    fn from_f64(v: f64) -> Self {
        if v.is_finite() {
            Self::Float(v)
        } else {
            Self::Null
        }
    }
}

impl Serialize for WsScalar {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Null => serializer.serialize_none(),
            Self::Bool(b) => serializer.serialize_bool(*b),
            Self::Int(i) => serializer.serialize_i64(*i),
            Self::Uint(u) => serializer.serialize_u64(*u),
            Self::Float(f) if f.is_finite() => serializer.serialize_f64(*f),
            Self::Float(_) => serializer.serialize_none(),
            Self::Str(s) => serializer.serialize_str(s),
        }
    }
}

/// General JSON value preserving Python dict insertion order and sanitizing non-finite floats.
#[derive(Debug, Clone)]
pub(crate) enum JsonVal {
    Scalar(WsScalar),
    Seq(Vec<JsonVal>),
    Map(Vec<(String, JsonVal)>),
}

impl Serialize for JsonVal {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Scalar(s) => s.serialize(serializer),
            Self::Seq(items) => {
                let mut seq = serializer.serialize_seq(Some(items.len()))?;
                for item in items {
                    seq.serialize_element(item)?;
                }
                seq.end()
            }
            Self::Map(entries) => {
                let mut map = serializer.serialize_map(Some(entries.len()))?;
                for (k, v) in entries {
                    map.serialize_entry(k, v)?;
                }
                map.end()
            }
        }
    }
}

#[derive(Debug, Clone, serde::Serialize)]
pub(crate) struct WsSignalValue {
    raw: WsScalar,
    value: WsScalar,
    unit: String,
    label: Option<String>,
    spn: Option<i64>,
}

/// Order-preserving map wrapper for signal dictionaries.
#[derive(Debug, Clone, Default)]
pub(crate) struct OrderedSignals(pub Vec<(String, WsSignalValue)>);

impl Serialize for OrderedSignals {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(Some(self.0.len()))?;
        for (k, v) in &self.0 {
            map.serialize_entry(k, v)?;
        }
        map.end()
    }
}

#[derive(Debug, Clone, serde::Serialize)]
pub(crate) struct WsJ1939Info {
    priority: i64,
    edp: i64,
    dp: i64,
    pf: i64,
    ps: i64,
    pdu_format: String,
    pgn: i64,
    pgn_hex: String,
    pgn_label: String,
    sa: i64,
    sa_hex: String,
    da: i64,
    da_hex: String,
    is_tp_control: bool,
    is_tp_data: bool,
    is_tp_reassembled: bool,
    tp_protocol: Option<String>,
    tp_total_bytes: Option<i64>,
    tp_packets: Option<i64>,
}

#[derive(Debug, Clone, serde::Serialize)]
pub(crate) struct WsFrame {
    seq: i64,
    timestamp: WsScalar,
    rel_time: WsScalar,
    dt: WsScalar,
    channel: String,
    direction: String,
    arbitration_id: i64,
    id_hex: String,
    frame_type: String,
    is_extended: bool,
    is_fd: bool,
    is_remote: bool,
    is_error: bool,
    dlc: usize,
    data_hex: String,
    data_ascii: String,
    message_name: Option<String>,
    sender: Option<String>,
    signals: OrderedSignals,
    j1939: Option<WsJ1939Info>,
}

fn extract_scalar(obj: &Bound<'_, PyAny>) -> PyResult<WsScalar> {
    if obj.is_none() {
        return Ok(WsScalar::Null);
    }
    if obj.is_instance_of::<PyBool>() {
        return Ok(WsScalar::Bool(obj.extract::<bool>()?));
    }
    if obj.is_instance_of::<PyInt>() {
        if let Ok(v) = obj.extract::<i64>() {
            return Ok(WsScalar::Int(v));
        }
        if let Ok(v) = obj.extract::<u64>() {
            return Ok(WsScalar::Uint(v));
        }
        let v = obj.extract::<f64>()?;
        return Ok(WsScalar::from_f64(v));
    }
    if obj.is_instance_of::<PyFloat>() {
        return Ok(WsScalar::from_f64(obj.extract::<f64>()?));
    }
    if let Ok(s) = obj.cast::<PyString>() {
        return Ok(WsScalar::Str(s.to_str()?.to_owned()));
    }
    // Fallback for string subclasses or Enum values
    if let Ok(s) = obj.extract::<String>() {
        return Ok(WsScalar::Str(s));
    }
    if let Ok(v) = obj.extract::<f64>() {
        return Ok(WsScalar::from_f64(v));
    }
    Err(PyValueError::new_err(format!(
        "Unsupported JSON scalar type: {}",
        obj.get_type().name()?
    )))
}

fn extract_json_val(obj: &Bound<'_, PyAny>) -> PyResult<JsonVal> {
    if obj.is_none()
        || obj.is_instance_of::<PyBool>()
        || obj.is_instance_of::<PyInt>()
        || obj.is_instance_of::<PyFloat>()
        || obj.is_instance_of::<PyString>()
    {
        return Ok(JsonVal::Scalar(extract_scalar(obj)?));
    }
    if let Ok(dict) = obj.cast::<PyDict>() {
        let mut entries = Vec::with_capacity(dict.len());
        for (k, v) in dict.iter() {
            let key = k.extract::<String>()?;
            entries.push((key, extract_json_val(&v)?));
        }
        return Ok(JsonVal::Map(entries));
    }
    if let Ok(list) = obj.cast::<PyList>() {
        let mut items = Vec::with_capacity(list.len());
        for item in list.iter() {
            items.push(extract_json_val(&item)?);
        }
        return Ok(JsonVal::Seq(items));
    }
    if let Ok(tuple) = obj.cast::<PyTuple>() {
        let mut items = Vec::with_capacity(tuple.len());
        for item in tuple.iter() {
            items.push(extract_json_val(&item)?);
        }
        return Ok(JsonVal::Seq(items));
    }
    Ok(JsonVal::Scalar(extract_scalar(obj)?))
}

fn get_field<'py>(
    obj: &Bound<'py, PyAny>,
    name: &Bound<'py, PyString>,
) -> PyResult<Bound<'py, PyAny>> {
    if let Ok(dict) = obj.cast::<PyDict>() {
        if let Some(val) = dict.get_item(name)? {
            return Ok(val);
        }
        return Err(PyValueError::new_err(format!("Missing dict field: {name}")));
    }
    obj.getattr(name)
}

fn get_opt_field<'py>(
    obj: &Bound<'py, PyAny>,
    name: &Bound<'py, PyString>,
) -> PyResult<Option<Bound<'py, PyAny>>> {
    if let Ok(dict) = obj.cast::<PyDict>() {
        return Ok(dict.get_item(name)?);
    }
    match obj.getattr(name) {
        Ok(v) => Ok(Some(v)),
        Err(_) => Ok(None),
    }
}

fn extract_signal_value(py: Python<'_>, obj: &Bound<'_, PyAny>) -> PyResult<WsSignalValue> {
    let raw = extract_scalar(&get_field(obj, intern!(py, "raw"))?)?;
    let value = extract_scalar(&get_field(obj, intern!(py, "value"))?)?;
    let unit = match get_opt_field(obj, intern!(py, "unit"))? {
        Some(v) if !v.is_none() => v.extract::<String>()?,
        _ => String::new(),
    };
    let label = match get_opt_field(obj, intern!(py, "label"))? {
        Some(v) if !v.is_none() => Some(v.extract::<String>()?),
        _ => None,
    };
    let spn = match get_opt_field(obj, intern!(py, "spn"))? {
        Some(v) if !v.is_none() => Some(v.extract::<i64>()?),
        _ => None,
    };
    Ok(WsSignalValue {
        raw,
        value,
        unit,
        label,
        spn,
    })
}

fn extract_signals(
    py: Python<'_>,
    signals: Option<&Bound<'_, PyDict>>,
) -> PyResult<OrderedSignals> {
    let Some(dict) = signals else {
        return Ok(OrderedSignals::default());
    };
    if dict.is_empty() {
        return Ok(OrderedSignals::default());
    }
    let mut out = Vec::with_capacity(dict.len());
    for (k, v) in dict.iter() {
        let key = k.extract::<String>()?;
        let val = extract_signal_value(py, &v)?;
        out.push((key, val));
    }
    Ok(OrderedSignals(out))
}

fn extract_j1939(py: Python<'_>, obj: Option<&Bound<'_, PyAny>>) -> PyResult<Option<WsJ1939Info>> {
    let Some(obj) = obj else {
        return Ok(None);
    };
    if obj.is_none() {
        return Ok(None);
    }
    Ok(Some(WsJ1939Info {
        priority: get_field(obj, intern!(py, "priority"))?.extract()?,
        edp: get_field(obj, intern!(py, "edp"))?.extract()?,
        dp: get_field(obj, intern!(py, "dp"))?.extract()?,
        pf: get_field(obj, intern!(py, "pf"))?.extract()?,
        ps: get_field(obj, intern!(py, "ps"))?.extract()?,
        pdu_format: get_field(obj, intern!(py, "pdu_format"))?.extract()?,
        pgn: get_field(obj, intern!(py, "pgn"))?.extract()?,
        pgn_hex: get_field(obj, intern!(py, "pgn_hex"))?.extract()?,
        pgn_label: get_field(obj, intern!(py, "pgn_label"))?.extract()?,
        sa: get_field(obj, intern!(py, "sa"))?.extract()?,
        sa_hex: get_field(obj, intern!(py, "sa_hex"))?.extract()?,
        da: get_field(obj, intern!(py, "da"))?.extract()?,
        da_hex: get_field(obj, intern!(py, "da_hex"))?.extract()?,
        is_tp_control: get_field(obj, intern!(py, "is_tp_control"))?.extract()?,
        is_tp_data: get_field(obj, intern!(py, "is_tp_data"))?.extract()?,
        is_tp_reassembled: get_field(obj, intern!(py, "is_tp_reassembled"))?.extract()?,
        tp_protocol: match get_opt_field(obj, intern!(py, "tp_protocol"))? {
            Some(v) if !v.is_none() => Some(v.extract()?),
            _ => None,
        },
        tp_total_bytes: match get_opt_field(obj, intern!(py, "tp_total_bytes"))? {
            Some(v) if !v.is_none() => Some(v.extract()?),
            _ => None,
        },
        tp_packets: match get_opt_field(obj, intern!(py, "tp_packets"))? {
            Some(v) if !v.is_none() => Some(v.extract()?),
            _ => None,
        },
    }))
}

fn extract_frame_record(py: Python<'_>, obj: &Bound<'_, PyAny>) -> PyResult<WsFrame> {
    let signals_any = get_field(obj, intern!(py, "signals"))?;
    let signals_dict = if signals_any.is_none() {
        None
    } else {
        Some(signals_any.cast::<PyDict>()?)
    };
    let j1939_any = get_opt_field(obj, intern!(py, "j1939"))?;

    Ok(WsFrame {
        seq: get_field(obj, intern!(py, "seq"))?.extract()?,
        timestamp: WsScalar::from_f64(get_field(obj, intern!(py, "timestamp"))?.extract()?),
        rel_time: WsScalar::from_f64(get_field(obj, intern!(py, "rel_time"))?.extract()?),
        dt: WsScalar::from_f64(get_field(obj, intern!(py, "dt"))?.extract()?),
        channel: get_field(obj, intern!(py, "channel"))?.extract()?,
        direction: get_field(obj, intern!(py, "direction"))?.extract()?,
        arbitration_id: get_field(obj, intern!(py, "arbitration_id"))?.extract()?,
        id_hex: get_field(obj, intern!(py, "id_hex"))?.extract()?,
        frame_type: get_field(obj, intern!(py, "frame_type"))?.extract()?,
        is_extended: get_field(obj, intern!(py, "is_extended"))?.extract()?,
        is_fd: get_field(obj, intern!(py, "is_fd"))?.extract()?,
        is_remote: get_field(obj, intern!(py, "is_remote"))?.extract()?,
        is_error: get_field(obj, intern!(py, "is_error"))?.extract()?,
        dlc: get_field(obj, intern!(py, "dlc"))?.extract()?,
        data_hex: get_field(obj, intern!(py, "data_hex"))?.extract()?,
        data_ascii: get_field(obj, intern!(py, "data_ascii"))?.extract()?,
        message_name: match get_opt_field(obj, intern!(py, "message_name"))? {
            Some(v) if !v.is_none() => Some(v.extract()?),
            _ => None,
        },
        sender: match get_opt_field(obj, intern!(py, "sender"))? {
            Some(v) if !v.is_none() => Some(v.extract()?),
            _ => None,
        },
        signals: extract_signals(py, signals_dict)?,
        j1939: extract_j1939(py, j1939_any.as_ref())?,
    })
}

#[cfg(test)]
pub(crate) fn write_ws_packet(
    msg_type: &str,
    server_time: f64,
    stats: &JsonVal,
    pre_serialized_frames: &[&str],
) -> Result<String, serde_json::Error> {
    let est_frames: usize = pre_serialized_frames.iter().map(|s| s.len() + 1).sum();
    let mut buf: Vec<u8> = Vec::with_capacity(256 + est_frames);
    buf.extend_from_slice(b"{\"type\":");
    serde_json::to_writer(&mut buf, msg_type)?;
    buf.extend_from_slice(b",\"server_time\":");
    serde_json::to_writer(&mut buf, &WsScalar::from_f64(server_time))?;
    buf.extend_from_slice(b",\"stats\":");
    serde_json::to_writer(&mut buf, stats)?;
    buf.extend_from_slice(b",\"frames\":[");
    for (idx, raw_frame) in pre_serialized_frames.iter().enumerate() {
        if idx > 0 {
            buf.push(b',');
        }
        buf.extend_from_slice(raw_frame.as_bytes());
    }
    buf.extend_from_slice(b"]}");
    // All written bytes are valid UTF-8 (serde_json output + valid &str inputs).
    Ok(String::from_utf8(buf).expect("serde_json produces valid UTF-8"))
}

/// Serialize one frame directly from raw fields into a compact JSON string.
#[allow(clippy::too_many_arguments)]
#[pyfunction]
#[pyo3(signature = (
    seq,
    timestamp,
    rel_time,
    dt,
    channel,
    direction,
    arbitration_id,
    id_hex,
    frame_type,
    is_extended,
    is_fd,
    is_remote,
    is_error,
    dlc,
    data_hex,
    data_ascii,
    message_name=None,
    sender=None,
    signals=None,
    j1939=None
))]
pub fn serialize_ws_frame(
    py: Python<'_>,
    seq: i64,
    timestamp: f64,
    rel_time: f64,
    dt: f64,
    channel: String,
    direction: String,
    arbitration_id: i64,
    id_hex: String,
    frame_type: String,
    is_extended: bool,
    is_fd: bool,
    is_remote: bool,
    is_error: bool,
    dlc: usize,
    data_hex: String,
    data_ascii: String,
    message_name: Option<String>,
    sender: Option<String>,
    signals: Option<&Bound<'_, PyDict>>,
    j1939: Option<&Bound<'_, PyAny>>,
) -> PyResult<String> {
    let frame = WsFrame {
        seq,
        timestamp: WsScalar::from_f64(timestamp),
        rel_time: WsScalar::from_f64(rel_time),
        dt: WsScalar::from_f64(dt),
        channel,
        direction,
        arbitration_id,
        id_hex,
        frame_type,
        is_extended,
        is_fd,
        is_remote,
        is_error,
        dlc,
        data_hex,
        data_ascii,
        message_name,
        sender,
        signals: extract_signals(py, signals)?,
        j1939: extract_j1939(py, j1939)?,
    };
    serde_json::to_string(&frame)
        .map_err(|e| PyValueError::new_err(format!("JSON serialization failed: {e}")))
}

/// Serialize a CanFrameRecord (or dict) into a compact JSON string.
#[pyfunction]
pub fn serialize_ws_frame_record(py: Python<'_>, record: &Bound<'_, PyAny>) -> PyResult<String> {
    let frame = extract_frame_record(py, record)?;
    serde_json::to_string(&frame)
        .map_err(|e| PyValueError::new_err(format!("JSON serialization failed: {e}")))
}

/// Package a WebSocket snapshot or frame_batch JSON envelope in one Rust pass.
///
/// Each element in `frames` may be either a pre-serialized JSON `str` (hot path)
/// or a `CanFrameRecord` / `dict` (serialized via serde_json on the fly).
#[pyfunction]
pub fn pack_ws_batch(
    py: Python<'_>,
    msg_type: &str,
    server_time: f64,
    stats: &Bound<'_, PyAny>,
    frames: &Bound<'_, PyAny>,
) -> PyResult<String> {
    let stats_val = extract_json_val(stats)?;
    let seq = frames.cast::<PySequence>()?;
    let count = seq.len()?;

    let mut buf: Vec<u8> = Vec::with_capacity(256 + count * 256);
    buf.extend_from_slice(b"{\"type\":");
    serde_json::to_writer(&mut buf, msg_type)
        .map_err(|e| PyValueError::new_err(format!("JSON serialization failed: {e}")))?;
    buf.extend_from_slice(b",\"server_time\":");
    serde_json::to_writer(&mut buf, &WsScalar::from_f64(server_time))
        .map_err(|e| PyValueError::new_err(format!("JSON serialization failed: {e}")))?;
    buf.extend_from_slice(b",\"stats\":");
    serde_json::to_writer(&mut buf, &stats_val)
        .map_err(|e| PyValueError::new_err(format!("JSON serialization failed: {e}")))?;
    buf.extend_from_slice(b",\"frames\":[");

    for idx in 0..count {
        if idx > 0 {
            buf.push(b',');
        }
        let item = seq.get_item(idx)?;
        if let Ok(s) = item.cast::<PyString>() {
            buf.extend_from_slice(s.to_str()?.as_bytes());
        } else {
            let frame = extract_frame_record(py, &item)?;
            serde_json::to_writer(&mut buf, &frame)
                .map_err(|e| PyValueError::new_err(format!("JSON serialization failed: {e}")))?;
        }
    }

    let _ = buf.write_all(b"]}");
    String::from_utf8(buf).map_err(|e| PyValueError::new_err(format!("Invalid UTF-8: {e}")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn sample_frame(with_j1939: bool) -> WsFrame {
        WsFrame {
            seq: 42,
            timestamp: WsScalar::from_f64(1700000000.123456),
            rel_time: WsScalar::from_f64(1.25),
            dt: WsScalar::from_f64(0.01),
            channel: "CAN1".to_owned(),
            direction: "Rx".to_owned(),
            arbitration_id: 0x18F00400,
            id_hex: "0x18F00400".to_owned(),
            frame_type: "Ext".to_owned(),
            is_extended: true,
            is_fd: false,
            is_remote: false,
            is_error: false,
            dlc: 8,
            data_hex: "00 00 00 40 1F 00 00 00".to_owned(),
            data_ascii: "...@....".to_owned(),
            message_name: Some("EEC1".to_owned()),
            sender: Some("Engine".to_owned()),
            signals: OrderedSignals(vec![
                (
                    "EngineSpeed".to_owned(),
                    WsSignalValue {
                        raw: WsScalar::Int(8000),
                        value: WsScalar::Float(1000.0),
                        unit: "rpm".to_owned(),
                        label: None,
                        spn: Some(190),
                    },
                ),
                (
                    "GearSelector".to_owned(),
                    WsSignalValue {
                        raw: WsScalar::Int(4),
                        value: WsScalar::Int(4),
                        unit: String::new(),
                        label: Some("Drive".to_owned()),
                        spn: None,
                    },
                ),
            ]),
            j1939: if with_j1939 {
                Some(WsJ1939Info {
                    priority: 3,
                    edp: 0,
                    dp: 0,
                    pf: 240,
                    ps: 4,
                    pdu_format: "PDU2".to_owned(),
                    pgn: 61444,
                    pgn_hex: "0x0F004".to_owned(),
                    pgn_label: "EEC1 (Electronic Engine Controller 1)".to_owned(),
                    sa: 0,
                    sa_hex: "0x00".to_owned(),
                    da: 255,
                    da_hex: "0xFF".to_owned(),
                    is_tp_control: false,
                    is_tp_data: false,
                    is_tp_reassembled: true,
                    tp_protocol: Some("BAM".to_owned()),
                    tp_total_bytes: Some(21),
                    tp_packets: Some(3),
                })
            } else {
                None
            },
        }
    }

    #[test]
    fn frame_serialization_preserves_exact_schema_and_numeric_types() {
        let json_str = serde_json::to_string(&sample_frame(true)).unwrap();
        let parsed: Value = serde_json::from_str(&json_str).unwrap();
        let obj = parsed.as_object().unwrap();

        let expected_keys = [
            "seq",
            "timestamp",
            "rel_time",
            "dt",
            "channel",
            "direction",
            "arbitration_id",
            "id_hex",
            "frame_type",
            "is_extended",
            "is_fd",
            "is_remote",
            "is_error",
            "dlc",
            "data_hex",
            "data_ascii",
            "message_name",
            "sender",
            "signals",
            "j1939",
        ];
        assert_eq!(obj.len(), expected_keys.len());
        for key in expected_keys {
            assert!(obj.contains_key(key), "missing key {key}");
        }

        // Exact int vs float preservation
        assert!(obj["seq"].is_i64());
        assert!(obj["signals"]["EngineSpeed"]["raw"].is_i64());
        assert!(obj["signals"]["EngineSpeed"]["value"].is_f64());
        assert_eq!(obj["signals"]["EngineSpeed"]["spn"], Value::from(190));
        assert_eq!(obj["signals"]["EngineSpeed"]["label"], Value::Null);
        assert!(obj["signals"]["GearSelector"]["value"].is_i64());
        assert_eq!(
            obj["signals"]["GearSelector"]["label"],
            Value::from("Drive")
        );
        assert_eq!(obj["signals"]["GearSelector"]["spn"], Value::Null);
        assert_eq!(obj["j1939"]["pgn"], Value::from(61444));
        assert_eq!(obj["j1939"]["tp_protocol"], Value::from("BAM"));
        assert_eq!(obj["j1939"]["tp_total_bytes"], Value::from(21));
    }

    #[test]
    fn non_finite_floats_serialize_safely_as_null() {
        let mut frame = sample_frame(false);
        frame.timestamp = WsScalar::from_f64(f64::NAN);
        frame.rel_time = WsScalar::from_f64(f64::INFINITY);
        frame.dt = WsScalar::from_f64(f64::NEG_INFINITY);
        frame.signals.0[0].1.value = WsScalar::from_f64(f64::NAN);

        let json_str = serde_json::to_string(&frame).unwrap();
        let parsed: Value = serde_json::from_str(&json_str).unwrap();
        assert_eq!(parsed["timestamp"], Value::Null);
        assert_eq!(parsed["rel_time"], Value::Null);
        assert_eq!(parsed["dt"], Value::Null);
        assert_eq!(parsed["signals"]["EngineSpeed"]["value"], Value::Null);
        assert_eq!(parsed["j1939"], Value::Null);
    }

    #[test]
    fn write_ws_packet_assembles_valid_envelope_with_preserialized_frames() {
        let f1 = serde_json::to_string(&sample_frame(true)).unwrap();
        let f2 = serde_json::to_string(&sample_frame(false)).unwrap();
        let stats = JsonVal::Map(vec![
            ("running".to_owned(), JsonVal::Scalar(WsScalar::Bool(true))),
            (
                "recording_written".to_owned(),
                JsonVal::Scalar(WsScalar::Int(12)),
            ),
            (
                "recording_error".to_owned(),
                JsonVal::Scalar(WsScalar::Null),
            ),
        ]);

        let packet = write_ws_packet("frame_batch", 1700000001.5, &stats, &[&f1, &f2]).unwrap();
        let parsed: Value = serde_json::from_str(&packet).unwrap();
        assert_eq!(parsed["type"], Value::from("frame_batch"));
        assert_eq!(parsed["server_time"], Value::from(1700000001.5));
        assert_eq!(parsed["stats"]["running"], Value::from(true));
        assert_eq!(parsed["stats"]["recording_written"], Value::from(12));
        assert_eq!(parsed["stats"]["recording_error"], Value::Null);
        assert_eq!(parsed["frames"].as_array().unwrap().len(), 2);
        assert_eq!(parsed["frames"][0]["j1939"]["pgn"], Value::from(61444));
        assert_eq!(parsed["frames"][1]["j1939"], Value::Null);
    }
}
