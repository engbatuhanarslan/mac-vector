mod compare;
mod dbc;
mod logs;
mod tp;
mod tx;
mod ws;
use pyo3::prelude::*;

/// Return the normalized 18-bit J1939 PGN from a CAN or DBC identifier.
#[pyfunction]
fn extract_pgn(can_id: u32) -> u32 {
    let id = can_id & 0x1fff_ffff;
    let pf = (id >> 16) & 0xff;
    let pgn = (id >> 8) & 0x3ffff;
    if pf < 240 {
        // PDU1 uses PS for the destination address, outside the PGN.
        pgn & !0xff
    } else {
        pgn
    }
}

#[pymodule]
fn macvector_rust_core(module: &Bound<'_, PyModule>) -> PyResult<()> {
    module.add_function(wrap_pyfunction!(compare::compare_logs, module)?)?;
    module.add_class::<logs::LogReader>()?;
    module.add_class::<logs::LogWriter>()?;
    module.add_class::<dbc::DbcDecoder>()?;
    module.add_class::<tp::TransportReassembler>()?;
    module.add_class::<tx::PeriodicTxJob>()?;
    module.add_function(wrap_pyfunction!(ws::serialize_ws_frame, module)?)?;
    module.add_function(wrap_pyfunction!(ws::serialize_ws_frame_record, module)?)?;
    module.add_function(wrap_pyfunction!(ws::pack_ws_batch, module)?)?;
    module.add_function(wrap_pyfunction!(extract_pgn, module)?)
}

#[cfg(test)]
mod tests {
    use super::extract_pgn;

    #[test]
    fn pdu1_drops_destination_and_keeps_page_bits() {
        assert_eq!(extract_pgn(0x1bef_ab12), 0x3ef00);
    }

    #[test]
    fn pdu2_keeps_group_extension_and_ignores_flags() {
        assert_eq!(extract_pgn(0xf8f0_ab12), 0xf0ab);
        assert_eq!(extract_pgn(u32::MAX), 0x3ffff);
    }
}
